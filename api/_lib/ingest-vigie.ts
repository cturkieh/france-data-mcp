/**
 * Vigie « le cron n'a jamais démarré » (dead-man's switch) — évaluateur pur.
 *
 * Toutes les alertes d'ingestion vivent DANS les jobs GitHub Actions
 * (`notify-ingest-anomaly`, `notify-ingest-failure`) : un cron qui ne démarre
 * jamais (quota épuisé, `schedule` désactivé, planification étranglée par
 * GitHub) ne produit aucune alerte. Ce module lit `ingest_log` (via
 * `getDataFreshness`) et dit, source par source, si le cron s'est tu trop
 * longtemps. Il est appelé chaque jour par un cron Vercel, HORS de GitHub
 * (`api/vigie-ingestion.ts`), qui relaie le verdict à un moniteur cron Sentry.
 *
 * Pur : aucune I/O, aucun Sentry — testable sans base ni réseau.
 */

import {
  INGEST_SOURCES,
  type IngestFreshnessRow,
  type IngestSource,
} from "../../src/storage/ingest-log.js";

/**
 * Planification du cron Vercel qui appelle la vigie, et du moniteur Sentry qui
 * attend son signal. SOURCE UNIQUE côté code : `vercel.json` ne peut pas
 * importer une constante, son égalité avec cette valeur est donc prouvée par
 * `api/vercel-config.test.ts`. Quotidien : le plan Hobby de Vercel refuse au
 * déploiement toute planification plus fréquente.
 */
export const VIGIE_CRON_PATH = "/api/vigie-ingestion";
export const VIGIE_CRON_SCHEDULE = "0 7 * * *";

/**
 * Écart maximal toléré, en jours, depuis le dernier run RÉUSSI du cron d'une
 * source. Au-delà, le cron est réputé muet.
 *
 * Ce n'est PAS `INGEST_CADENCE.maxAgeDays` : ce dernier borne l'âge de la
 * DONNÉE servie (DVF, livré par semestre → 230 jours), alors qu'ici on borne le
 * silence du CRON. Le cron DVF tourne chaque mois, et un run court-circuité
 * `same_checksum` (fichier amont identique) compte comme succès et remet
 * `staleness_days` à zéro : un cron vivant ne dépasse donc jamais ~1 mois
 * même quand la donnée a 6 mois. Calibrage : deux cadences pour l'hebdo
 * (Ameli, CDS → 14) et le bimensuel (FINESS → 30), une cadence et demie pour
 * le mensuel (RPPS, Sit@del, DVF → 45), un millésime plus un mois pour
 * l'annuel (IRIS → 400). Invariant testé : jamais au-dessus de `maxAgeDays`.
 *
 * Typé `Record<IngestSource, number>` : une nouvelle source sans seuil casse
 * la compilation.
 */
export const CRON_MAX_GAP_DAYS: Record<IngestSource, number> = {
  finess: 30,
  ameli_ps: 14,
  cds: 14,
  rpps: 45,
  sitadel: 45,
  iris: 400,
  dvf: 45,
};

/** Statut binaire partagé par le verdict, le check-in et la réponse HTTP. */
export type LivenessStatus = "ok" | "error";

export interface OverdueSource {
  source: IngestSource;
  /** `null` : aucun succès connu (ou source absente de la lecture). */
  staleness_days: number | null;
  max_gap_days: number;
  last_success_at: string | null;
  last_attempt_status: string | null;
}

export interface CronLivenessVerdict {
  status: LivenessStatus;
  overdue: OverdueSource[];
  /** Nombre de sources évaluées (toujours `INGEST_SOURCES.length`). */
  checked: number;
}

/** En dessous, l'âge négatif n'est plus un simple décalage d'horloge (cf. `evaluateCronLiveness`). */
const FUTURE_TOLERANCE_DAYS = -1;

/**
 * Évalue la vivacité des crons. Une source est en retard si :
 *  - elle n'a aucun succès connu (`staleness_days === null`) ;
 *  - `staleness_days > CRON_MAX_GAP_DAYS[source]` (borne stricte) ;
 *  - `staleness_days < -1` : date de fin plus d'un jour dans le futur
 *    (horloge ou écriture fautive), donc donnée incohérente, jamais « fraîche ».
 *    `-1` reste fraîche : `ageInDays` arrondit par `Math.floor`, un succès
 *    quelques millisecondes « dans le futur » (décalage d'horloge base/Vercel)
 *    donne déjà `-1` ;
 *  - elle est absente de `rows` (jamais de « ok » par omission).
 *
 * Critère = `staleness_days` SEUL, pas `data_age_days` : la « source tarie »
 * (donnée qui ne bouge plus alors que le cron tourne) a déjà sa vigie
 * post-cron ; la mêler ici garderait le moniteur rouge pendant tout un gel
 * amont (Ameli CDS, gel CNAM) et masquerait le vrai signal, un cron muet.
 */
export function evaluateCronLiveness(rows: readonly IngestFreshnessRow[]): CronLivenessVerdict {
  const bySource = new Map<IngestSource, IngestFreshnessRow>();
  for (const row of rows) bySource.set(row.source, row);

  const overdue: OverdueSource[] = [];
  for (const source of INGEST_SOURCES) {
    const maxGap = CRON_MAX_GAP_DAYS[source];
    const row = bySource.get(source);
    const staleness = row?.staleness_days ?? null;
    // `null` couvre aussi la source absente de la lecture.
    if (staleness === null || staleness < FUTURE_TOLERANCE_DAYS || staleness > maxGap) {
      overdue.push({
        source,
        staleness_days: staleness,
        max_gap_days: maxGap,
        last_success_at: row?.last_success_at ?? null,
        last_attempt_status: row?.last_attempt_status ?? null,
      });
    }
  }

  return {
    status: overdue.length === 0 ? "ok" : "error",
    overdue,
    checked: INGEST_SOURCES.length,
  };
}

/**
 * Phrase lisible pour UNE source en retard (message Sentry, logs). Ne dit pas
 * « cron muet » : un cron qui tourne et échoue est aussi en retard, d'où la
 * dernière tentative quand elle est connue.
 */
export function describeOverdueSource(o: OverdueSource): string {
  const attempt =
    o.last_attempt_status === null ? "" : ` (dernière tentative : ${o.last_attempt_status})`;
  if (o.staleness_days === null) {
    return `${o.source} : aucun succès connu${attempt}`;
  }
  if (o.staleness_days < FUTURE_TOLERANCE_DAYS) {
    return `${o.source} : date du dernier succès dans le futur (${o.last_success_at ?? "?"})`;
  }
  return `${o.source} : sans succès depuis ${o.staleness_days} j, seuil ${o.max_gap_days} j${attempt}`;
}

/** Phrase lisible nommant toutes les sources en retard (logs). */
export function describeOverdue(overdue: readonly OverdueSource[]): string {
  return `Vigie ingestion : ${overdue.map(describeOverdueSource).join(" ; ")}`;
}
