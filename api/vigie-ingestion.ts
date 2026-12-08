/**
 * Endpoint `/api/vigie-ingestion` — dead-man's switch des crons d'ingestion.
 *
 * Appelé chaque jour par un cron Vercel (`vercel.json`, `crons`), donc HORS de
 * GitHub Actions : un cron GitHub qui ne démarre jamais (quota épuisé,
 * `schedule` désactivé, planification étranglée) ne produit aucune alerte de
 * l'intérieur. L'endpoint lit `ingest_log`, évalue les 7 sources
 * (`evaluateCronLiveness`) et envoie UN check-in au moniteur cron Sentry
 * `ingestion-crons` (un seul moniteur pour toutes les sources : le plan
 * gratuit n'en inclut qu'un). Pannes rendues visibles :
 *  - une source sans succès au-delà de son seuil → check-in `error` (l'agrégat)
 *    + UNE issue Sentry PAR source (fingerprint `["ingest_vigie_overdue",
 *    source]`) : une deuxième source qui se tait pendant qu'une première est
 *    déjà rouge notifie à son tour ;
 *  - lecture d'`ingest_log` en échec ou trop lente (> 4 s) → check-in `error`
 *    + exception, jamais « ok » ;
 *  - la vigie elle-même qui ne tourne plus → Sentry ne reçoit plus de
 *    check-in et marque le moniteur « manqué ».
 *
 * Lecture publique, effets de bord réservés au cron authentifié EN PRODUCTION :
 *  - tout GET calcule et renvoie le verdict : c'est une page d'état, jamais
 *    de 401. Le statut est CALCULÉ côté serveur à partir de la base (un tiers
 *    ne peut pas forger un « ok »), `getDataFreshness` est en cache 5 minutes,
 *    et la réponse ne contient que des dates et statuts déjà publics via le
 *    tool MCP `data_freshness` ;
 *  - les effets Sentry (check-in, messages, exception) ne partent que pour
 *    l'appel du cron Vercel portant `Authorization: Bearer $CRON_SECRET`
 *    (Vercel l'envoie dès que la variable existe), et seulement si
 *    `VERCEL_ENV === "production"`. Sans ce garde, le dépôt étant public et le
 *    chemin connu, boucler sur l'URL pendant un retard (état qui dure des
 *    jours) brûlerait le quota d'événements Sentry ; et Sentry marque
 *    « manqué » tout environnement de moniteur qui a reçu un check-in puis se
 *    tait, un preview ne doit donc jamais en créer un ;
 *  - deux pannes de configuration rendraient la vigie inerte en silence, elles
 *    sont donc bruyantes (`console.error` à chaque appel + UNE alerte `error`
 *    par instance) : `CRON_SECRET` absent en production
 *    (`cron_secret_missing`), et un appel qui se réclame du cron Vercel
 *    (en-tête `x-vercel-cron-schedule` ou user-agent `vercel-cron…`) avec un
 *    jeton refusé (`cron_auth_rejected`). Ces en-têtes sont falsifiables :
 *    c'est accepté parce que l'effet est borné à un événement par instance.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getDataFreshness } from "../src/storage/ingest-log.js";
import {
  type CronLivenessVerdict,
  type LivenessStatus,
  type OverdueSource,
  VIGIE_CRON_SCHEDULE,
  describeOverdue,
  describeOverdueSource,
  evaluateCronLiveness,
} from "./_lib/ingest-vigie.js";
import { type OnceWarner, onceWarner } from "./_lib/once-warner.js";
import {
  type CronCheckInOutcome,
  type CronMonitorConfig,
  captureCronCheckIn,
  captureIngestVigieAlert,
  captureIngestVigieException,
  flushSentry,
} from "./_lib/sentry.js";

export const VIGIE_MONITOR_SLUG = "ingestion-crons";

/** Délai de lecture d'`ingest_log` : 4 s + 4 s de flush tiennent sous `maxDuration` 10 s. */
export const VIGIE_READ_TIMEOUT_MS = 4000;
export const VIGIE_FLUSH_TIMEOUT_MS = 4000;

/**
 * Config du moniteur, versionnée ici et poussée par chaque check-in (upsert).
 *  - `schedule` : le crontab du cron Vercel (source unique `VIGIE_CRON_SCHEDULE`).
 *  - `checkinMargin` 120 min : le plan Hobby de Vercel déclenche un cron
 *    n'importe quand dans l'heure prévue ; 2 h évitent un faux « manqué ».
 *  - `maxRuntime` 5 min : sans objet pour un heartbeat, borné court par principe.
 *  - `failureIssueThreshold` / `recoveryThreshold` 1 : un seul jour rouge
 *    ouvre l'issue, un seul jour vert la résout.
 */
export const VIGIE_MONITOR_CONFIG: CronMonitorConfig = {
  schedule: { type: "crontab", value: VIGIE_CRON_SCHEDULE },
  checkinMargin: 120,
  maxRuntime: 5,
  timezone: "UTC",
  failureIssueThreshold: 1,
  recoveryThreshold: 1,
};

/** État du check-in Sentry dans la réponse. */
export type VigieCheckinState =
  | CronCheckInOutcome
  | "flush_timeout"
  | "skipped_non_production"
  | "skipped_unauthenticated"
  | "cron_secret_missing"
  | "cron_auth_rejected";

interface VigieResponseBase {
  checkin: VigieCheckinState;
  timestamp: string;
}

/** Réponse : verdict évalué, ou échec de lecture (champ `error` obligatoire). */
export type VigieResponse =
  | (VigieResponseBase & {
      status: LivenessStatus;
      checked: number;
      overdue: OverdueSource[];
      error?: never;
    })
  | (VigieResponseBase & { status: "error"; checked: 0; overdue: []; error: string });

// ── Mode d'appel ─────────────────────────────────────────────────────────

type CallMode =
  | "production_cron"
  | "non_production"
  | "unauthenticated"
  | "cron_secret_missing"
  | "cron_auth_rejected";

interface SystemicAlert {
  fingerprint: string;
  message: string;
  warner: OnceWarner;
}

const SECRET_MISSING: SystemicAlert = {
  fingerprint: "ingest_vigie_cron_secret_missing",
  message:
    "vigie-ingestion : CRON_SECRET absent en production, la vigie des crons n'émet aucun check-in",
  warner: onceWarner(),
};

const AUTH_REJECTED: SystemicAlert = {
  fingerprint: "ingest_vigie_cron_auth_rejected",
  message:
    "vigie-ingestion : appel du cron Vercel refusé (jeton ne correspondant pas à CRON_SECRET), aucun check-in émis",
  warner: onceWarner(),
};

/** Test-only : réarme les alertes one-shot. */
export function __resetVigieForTesting(): void {
  SECRET_MISSING.warner.reset();
  AUTH_REJECTED.warner.reset();
}

type Policy =
  | { emit: true }
  | { emit: false; checkin: VigieCheckinState; systemic?: SystemicAlert };

/**
 * Seule source du droit d'émettre et de l'état `checkin` hors émission.
 * `switch` exhaustif : un mode ajouté sans cas casse la compilation au lieu
 * d'envoyer un check-in.
 */
function policyFor(mode: CallMode): Policy {
  switch (mode) {
    case "production_cron":
      return { emit: true };
    case "non_production":
      return { emit: false, checkin: "skipped_non_production" };
    case "unauthenticated":
      return { emit: false, checkin: "skipped_unauthenticated" };
    case "cron_secret_missing":
      return { emit: false, checkin: "cron_secret_missing", systemic: SECRET_MISSING };
    case "cron_auth_rejected":
      return { emit: false, checkin: "cron_auth_rejected", systemic: AUTH_REJECTED };
    default: {
      const unreachable: never = mode;
      throw new Error(`[france-data-mcp] vigie-ingestion : mode inconnu ${String(unreachable)}`);
    }
  }
}

function cronSecret(): string | null {
  const secret = process.env.CRON_SECRET?.trim();
  return secret ? secret : null;
}

/**
 * Vrai si l'en-tête `Authorization` vaut `Bearer <secret>`. Les deux côtés
 * sont normalisés par `trim()` : un parseur HTTP retire les blancs de bord
 * d'un en-tête, une variable d'env peut en porter un. Comparaison à temps
 * constant sur des empreintes SHA-256 : deux buffers de même longueur quel
 * que soit l'en-tête reçu, ni le contenu ni la longueur du secret ne fuient.
 */
export function isAuthorizedCronCall(header: unknown, secret: string): boolean {
  if (typeof header !== "string") return false;
  const digest = (v: string): Buffer => createHash("sha256").update(v, "utf8").digest();
  return timingSafeEqual(digest(header.trim()), digest(`Bearer ${secret.trim()}`));
}

/** L'appel se réclame-t-il du cron Vercel ? (en-têtes falsifiables, cf. en-tête du fichier) */
function claimsVercelCron(req: VercelRequest): boolean {
  const schedule = req.headers["x-vercel-cron-schedule"];
  if (typeof schedule === "string" && schedule.length > 0) return true;
  const ua = req.headers["user-agent"];
  return typeof ua === "string" && ua.startsWith("vercel-cron");
}

function callMode(req: VercelRequest): CallMode {
  const production = process.env.VERCEL_ENV === "production";
  const secret = cronSecret();
  if (secret === null) return production ? "cron_secret_missing" : "unauthenticated";
  if (isAuthorizedCronCall(req.headers.authorization, secret)) {
    return production ? "production_cron" : "non_production";
  }
  return production && claimsVercelCron(req) ? "cron_auth_rejected" : "unauthenticated";
}

// ── Lecture ──────────────────────────────────────────────────────────────

type Evaluation =
  | { ok: true; verdict: CronLivenessVerdict }
  | { ok: false; err: unknown; reason: string };

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lecture trop lente (> ${ms} ms)`)), ms);
  });
  try {
    // `race` attache un gestionnaire à `promise` : un rejet tardif après le
    // délai n'est pas une rejection non gérée.
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function evaluate(): Promise<Evaluation> {
  try {
    const rows = await withTimeout(getDataFreshness(), VIGIE_READ_TIMEOUT_MS);
    return { ok: true, verdict: evaluateCronLiveness(rows) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // Log à chaque appel (gratuit) ; l'exception Sentry, elle, est réservée
    // au cron authentifié en production (cf. handler).
    console.error(`[france-data-mcp] vigie-ingestion : lecture ingest_log impossible : ${reason}`);
    return { ok: false, err, reason };
  }
}

// ── Effets ───────────────────────────────────────────────────────────────

function emitAlerts(evaluation: Evaluation): void {
  if (!evaluation.ok) {
    captureIngestVigieException("ingest_vigie_read_failed", evaluation.err);
    return;
  }
  for (const overdue of evaluation.verdict.overdue) {
    captureIngestVigieAlert(
      ["ingest_vigie_overdue", overdue.source],
      `Vigie ingestion : ${describeOverdueSource(overdue)}`,
      { ...overdue },
      { "ingest.source": overdue.source },
    );
  }
}

function sendCheckIn(status: LivenessStatus): VigieCheckinState {
  const outcome = captureCronCheckIn(VIGIE_MONITOR_SLUG, status, VIGIE_MONITOR_CONFIG);
  if (outcome === "sentry_disabled") {
    // En production, une vigie sans Sentry est une vigie aveugle : le
    // moniteur ne reçoit rien et finira « manqué » sans dire pourquoi.
    console.error(
      "[france-data-mcp] vigie-ingestion : Sentry désactivé en production, check-in non émis",
    );
  }
  return outcome;
}

function raiseSystemic(alert: SystemicAlert): void {
  console.error(`[france-data-mcp] ${alert.message}`);
  alert.warner.warn(() => captureIngestVigieAlert([alert.fingerprint], alert.message, {}));
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method === "HEAD") {
    res.status(200).end();
    return;
  }

  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const policy = policyFor(callMode(req));
  const evaluation = await evaluate();
  const status: LivenessStatus =
    evaluation.ok && evaluation.verdict.status === "ok" ? "ok" : "error";

  if (evaluation.ok && evaluation.verdict.status === "error") {
    console.error(`[france-data-mcp] ${describeOverdue(evaluation.verdict.overdue)}`);
  }

  let checkin: VigieCheckinState;
  if (policy.emit) {
    emitAlerts(evaluation);
    checkin = sendCheckIn(status);
  } else {
    if (policy.systemic) raiseSystemic(policy.systemic);
    checkin = policy.checkin;
  }

  // Flush AVANT la réponse : Vercel coupe le process juste après. Un check-in
  // remis au SDK mais resté en file n'est pas « envoyé ».
  const flushed = await flushSentry(VIGIE_FLUSH_TIMEOUT_MS);
  if (checkin === "sent" && !flushed) {
    console.error(
      "[france-data-mcp] vigie-ingestion : flush Sentry incomplet, check-in peut-être perdu",
    );
    checkin = "flush_timeout";
  }

  const timestamp = new Date().toISOString();
  const body: VigieResponse = evaluation.ok
    ? {
        status,
        checked: evaluation.verdict.checked,
        overdue: evaluation.verdict.overdue,
        checkin,
        timestamp,
      }
    : {
        status: "error",
        checked: 0,
        overdue: [],
        checkin,
        error: `lecture ingest_log impossible : ${evaluation.reason}`,
        timestamp,
      };
  res.status(200).json(body);
}
