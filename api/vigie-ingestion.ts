/**
 * Endpoint `/api/vigie-ingestion` — dead-man's switch des crons d'ingestion.
 *
 * Appelé chaque jour par un cron Vercel (`vercel.json`, `crons`), donc HORS de
 * GitHub Actions : un cron GitHub qui ne démarre jamais (quota épuisé,
 * `schedule` désactivé, planification étranglée) ne produit aucune alerte de
 * l'intérieur. L'endpoint lit `ingest_log`, évalue les 7 sources
 * (`evaluateCronLiveness`) et envoie UN check-in au moniteur cron Sentry
 * `ingestion-crons` (un seul moniteur pour toutes les sources : le plan
 * gratuit n'en inclut qu'un). Deux pannes distinctes deviennent visibles :
 *  - un cron d'ingestion muet → check-in `error` + issue Sentry nommant les
 *    sources en retard ;
 *  - la vigie elle-même qui ne tourne plus → Sentry ne reçoit plus de
 *    check-in et marque le moniteur « manqué ».
 *
 * Lecture publique, effets de bord réservés au cron authentifié :
 *  - tout GET calcule et renvoie le verdict : c'est une page d'état, jamais
 *    de 401. Le statut est CALCULÉ côté serveur à partir de la base (un tiers
 *    ne peut pas forger un « ok »), `getDataFreshness` est en cache 5 minutes,
 *    et la réponse ne contient que des dates et statuts déjà publics via le
 *    tool MCP `data_freshness` ;
 *  - les effets Sentry (check-in, message d'alerte, exception) ne partent que
 *    pour l'appel du cron Vercel, reconnu à son en-tête
 *    `Authorization: Bearer $CRON_SECRET` (Vercel l'envoie dès que la variable
 *    `CRON_SECRET` existe). Sans ce garde, le dépôt étant public et le chemin
 *    connu, boucler sur l'URL pendant qu'une source est en retard (état qui
 *    dure des jours) brûlerait le quota d'événements Sentry : le plafond de
 *    6 check-ins/minute ne protège que les check-ins, pas les messages ;
 *  - `CRON_SECRET` absent en production : la vigie serait inerte en silence.
 *    D'où `checkin: "cron_secret_missing"`, un `console.error` à chaque appel
 *    et UN avertissement de config Sentry par instance (seul effet Sentry
 *    permis sans authentification, et borné).
 *
 * Le check-in ne part QUE si `VERCEL_ENV === "production"` : Sentry marque
 * « manqué » tout environnement de moniteur qui a reçu un check-in puis se
 * tait, un déploiement preview ne doit donc jamais en créer un.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getDataFreshness } from "../src/storage/ingest-log.js";
import {
  type CronLivenessVerdict,
  VIGIE_CRON_SCHEDULE,
  describeOverdue,
  evaluateCronLiveness,
} from "./_lib/ingest-vigie.js";
import { prodOnlyConfigWarner } from "./_lib/once-warner.js";
import {
  type CronMonitorConfig,
  captureCronCheckIn,
  captureIngestVigieAlert,
  captureIngestVigieException,
  captureMcpConfigWarning,
  flushSentry,
} from "./_lib/sentry.js";

export const VIGIE_MONITOR_SLUG = "ingestion-crons";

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
  | "sent"
  | "failed"
  | "sentry_disabled"
  | "skipped_non_production"
  | "skipped_unauthenticated"
  | "cron_secret_missing";

export interface VigieResponse {
  status: "ok" | "error";
  checked: number;
  overdue: CronLivenessVerdict["overdue"];
  checkin: VigieCheckinState;
  /** Présent uniquement quand la lecture d'`ingest_log` a échoué. */
  error?: string;
  timestamp: string;
}

const CRON_SECRET_MISSING_MESSAGE =
  "vigie-ingestion : CRON_SECRET absent en production, la vigie des crons n'émet aucun check-in";

/** Un avertissement de config Sentry par instance (mécanisme one-shot partagé). */
const cronSecretMissingWarner = prodOnlyConfigWarner(
  "ingest_vigie_cron_secret_missing",
  CRON_SECRET_MISSING_MESSAGE,
  captureMcpConfigWarning,
);

/** Test-only : réarme l'avertissement one-shot. */
export function __resetVigieForTesting(): void {
  cronSecretMissingWarner.reset();
}

function cronSecret(): string | null {
  const secret = process.env.CRON_SECRET;
  return typeof secret === "string" && secret.trim().length > 0 ? secret : null;
}

/**
 * Vrai si l'en-tête `Authorization` vaut exactement `Bearer <secret>`.
 * Comparaison à temps constant sur des empreintes SHA-256 : deux buffers de
 * même longueur quel que soit l'en-tête reçu, donc ni le contenu ni la
 * longueur du secret ne fuient par le temps de réponse.
 */
export function isAuthorizedCronCall(header: unknown, secret: string): boolean {
  if (typeof header !== "string") return false;
  const digest = (v: string): Buffer => createHash("sha256").update(v, "utf8").digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

type CallMode =
  | { kind: "cron_secret_missing" }
  | { kind: "unauthenticated" }
  | { kind: "authenticated" };

function callMode(req: VercelRequest): CallMode {
  const secret = cronSecret();
  if (secret === null) {
    return process.env.VERCEL_ENV === "production"
      ? { kind: "cron_secret_missing" }
      : { kind: "unauthenticated" };
  }
  return isAuthorizedCronCall(req.headers.authorization, secret)
    ? { kind: "authenticated" }
    : { kind: "unauthenticated" };
}

function sendCheckIn(status: "ok" | "error"): VigieCheckinState {
  if (process.env.VERCEL_ENV !== "production") return "skipped_non_production";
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

type Evaluation =
  | { ok: true; verdict: CronLivenessVerdict }
  | { ok: false; err: unknown; reason: string };

async function evaluate(): Promise<Evaluation> {
  try {
    return { ok: true, verdict: evaluateCronLiveness(await getDataFreshness()) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // Log à chaque appel (gratuit) ; l'exception Sentry, elle, est réservée
    // au cron authentifié (cf. handler).
    console.error(`[france-data-mcp] vigie-ingestion : lecture ingest_log impossible : ${reason}`);
    return { ok: false, err, reason };
  }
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

  const mode = callMode(req);
  const effects = mode.kind === "authenticated";
  const evaluation = await evaluate();
  const status: "ok" | "error" =
    evaluation.ok && evaluation.verdict.status === "ok" ? "ok" : "error";

  // Logs à chaque appel (gratuits) ; effets Sentry au seul cron authentifié.
  if (evaluation.ok) {
    if (evaluation.verdict.status === "error") {
      const message = describeOverdue(evaluation.verdict.overdue);
      console.error(`[france-data-mcp] ${message}`);
      if (effects) {
        captureIngestVigieAlert("ingest_vigie_overdue", message, {
          overdue_sources: evaluation.verdict.overdue.map((o) => o.source),
          overdue: evaluation.verdict.overdue,
        });
      }
    }
  } else {
    // Ne jamais répondre « ok » quand on n'a pas pu lire : un check-in
    // `error` rend la panne de lecture visible dans le moniteur (log déjà
    // émis par `evaluate`).
    if (effects) captureIngestVigieException("ingest_vigie_read_failed", evaluation.err);
  }

  let checkin: VigieCheckinState;
  if (mode.kind === "cron_secret_missing") {
    console.error(`[france-data-mcp] ${CRON_SECRET_MISSING_MESSAGE}`);
    cronSecretMissingWarner.warn();
    checkin = "cron_secret_missing";
  } else if (mode.kind === "unauthenticated") {
    checkin = "skipped_unauthenticated";
  } else {
    checkin = sendCheckIn(status);
  }

  const body: VigieResponse = evaluation.ok
    ? {
        status,
        checked: evaluation.verdict.checked,
        overdue: evaluation.verdict.overdue,
        checkin,
        timestamp: new Date().toISOString(),
      }
    : {
        status,
        checked: 0,
        overdue: [],
        checkin,
        error: `lecture ingest_log impossible : ${evaluation.reason}`,
        timestamp: new Date().toISOString(),
      };

  // Vercel coupe le process juste après la réponse : sans flush, le check-in
  // et l'alerte en file d'attente seraient perdus. No-op si rien n'a été émis.
  await flushSentry();
  res.status(200).json(body);
}
