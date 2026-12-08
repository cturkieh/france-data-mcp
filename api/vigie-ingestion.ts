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
 * Pas d'authentification, volontairement :
 *  - le statut est CALCULÉ côté serveur à partir de la base ; un appelant
 *    tiers ne peut pas forger un « ok », seulement redéclencher le même
 *    calcul ;
 *  - `getDataFreshness` est en cache 5 minutes : un appel répété ne martèle
 *    pas la base ;
 *  - Sentry plafonne les check-ins à 6 par minute et par moniteur : un abus
 *    ne peut pas noyer le moniteur ;
 *  - la réponse ne contient que des dates et des statuts déjà publics via le
 *    tool MCP `data_freshness`, aucun secret ni valeur d'environnement.
 *
 * Le check-in ne part QUE si `VERCEL_ENV === "production"` : Sentry marque
 * « manqué » tout environnement de moniteur qui a reçu un check-in puis se
 * tait, un déploiement preview ne doit donc jamais en créer un.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getDataFreshness } from "../src/storage/ingest-log.js";
import {
  type CronLivenessVerdict,
  VIGIE_CRON_SCHEDULE,
  describeOverdue,
  evaluateCronLiveness,
} from "./_lib/ingest-vigie.js";
import {
  type CronMonitorConfig,
  captureCronCheckIn,
  captureIngestVigieAlert,
  captureIngestVigieException,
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
export type VigieCheckinState = "sent" | "failed" | "sentry_disabled" | "skipped_non_production";

export interface VigieResponse {
  status: "ok" | "error";
  checked: number;
  overdue: CronLivenessVerdict["overdue"];
  checkin: VigieCheckinState;
  /** Présent uniquement quand la lecture d'`ingest_log` a échoué. */
  error?: string;
  timestamp: string;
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

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method === "HEAD") {
    res.status(200).end();
    return;
  }

  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  let body: VigieResponse;
  try {
    const verdict = evaluateCronLiveness(await getDataFreshness());
    if (verdict.status === "error") {
      const message = describeOverdue(verdict.overdue);
      console.error(`[france-data-mcp] ${message}`);
      captureIngestVigieAlert("ingest_vigie_overdue", message, {
        overdue_sources: verdict.overdue.map((o) => o.source),
        overdue: verdict.overdue,
      });
    }
    body = {
      status: verdict.status,
      checked: verdict.checked,
      overdue: verdict.overdue,
      checkin: sendCheckIn(verdict.status),
      timestamp: new Date().toISOString(),
    };
  } catch (err) {
    // Ne jamais répondre « ok » quand on n'a pas pu lire : un check-in
    // `error` rend la panne de lecture visible dans le moniteur.
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[france-data-mcp] vigie-ingestion : lecture ingest_log impossible : ${reason}`);
    captureIngestVigieException("ingest_vigie_read_failed", err);
    body = {
      status: "error",
      checked: 0,
      overdue: [],
      checkin: sendCheckIn("error"),
      error: `lecture ingest_log impossible : ${reason}`,
      timestamp: new Date().toISOString(),
    };
  }

  // Vercel coupe le process juste après la réponse : sans flush, le check-in
  // et l'alerte en file d'attente seraient perdus.
  await flushSentry();
  res.status(200).json(body);
}
