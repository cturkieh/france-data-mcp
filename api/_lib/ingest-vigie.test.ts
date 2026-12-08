import { describe, expect, it } from "vitest";
import {
  INGEST_CADENCE,
  INGEST_SOURCES,
  type IngestFreshnessRow,
  type IngestSource,
} from "../../src/storage/ingest-log.js";
import {
  CRON_MAX_GAP_DAYS,
  type OverdueSource,
  describeOverdue,
  describeOverdueSource,
  evaluateCronLiveness,
} from "./ingest-vigie.js";

function row(source: IngestSource, staleness_days: number | null): IngestFreshnessRow {
  return {
    source,
    last_success_at: staleness_days === null ? null : "2026-12-01T03:00:00.000Z",
    last_success_row_count: staleness_days === null ? null : 1000,
    last_attempt_at: "2026-12-01T03:00:00.000Z",
    last_attempt_status: staleness_days === null ? "failed" : "success",
    staleness_days,
    last_data_change_at: null,
    data_age_days: null,
    expected_max_age_days: INGEST_CADENCE[source].maxAgeDays,
    cadence_hint: INGEST_CADENCE[source].hint,
  };
}

/** Toutes les sources fraîches (1 jour), avec surcharge ponctuelle. */
function allFresh(overrides: Partial<Record<IngestSource, number | null>> = {}) {
  return INGEST_SOURCES.map((s) => row(s, s in overrides ? (overrides[s] ?? null) : 1));
}

describe("CRON_MAX_GAP_DAYS", () => {
  it("couvre toutes les sources et ne dépasse jamais l'âge maximal de la donnée", () => {
    for (const s of INGEST_SOURCES) {
      expect(CRON_MAX_GAP_DAYS[s]).toBeGreaterThan(0);
      // Un cron peut tourner plus souvent que la donnée ne change (DVF), jamais
      // l'inverse : un seuil de silence plus large que l'âge toléré de la donnée
      // laisserait `data_freshness` passer au rouge avant la vigie.
      expect(CRON_MAX_GAP_DAYS[s]).toBeLessThanOrEqual(INGEST_CADENCE[s].maxAgeDays);
    }
  });
});

describe("evaluateCronLiveness", () => {
  it("ok quand toutes les sources ont un succès récent", () => {
    const v = evaluateCronLiveness(allFresh());
    expect(v).toEqual({ status: "ok", overdue: [], checked: INGEST_SOURCES.length });
  });

  it("en retard au-delà du seuil, avec le détail de la source", () => {
    const v = evaluateCronLiveness(allFresh({ ameli_ps: 20 }));
    expect(v.status).toBe("error");
    expect(v.overdue).toEqual([
      {
        source: "ameli_ps",
        staleness_days: 20,
        max_gap_days: 14,
        last_success_at: "2026-12-01T03:00:00.000Z",
        last_attempt_status: "success",
      },
    ]);
  });

  it("borne stricte : pile au seuil = ok, un jour de plus = en retard", () => {
    expect(evaluateCronLiveness(allFresh({ rpps: 45 })).status).toBe("ok");
    const v = evaluateCronLiveness(allFresh({ rpps: 46 }));
    expect(v.overdue.map((o) => o.source)).toEqual(["rpps"]);
  });

  it("aucun succès connu (staleness_days null) = en retard", () => {
    const v = evaluateCronLiveness(allFresh({ iris: null }));
    expect(v.status).toBe("error");
    expect(v.overdue).toEqual([
      expect.objectContaining({ source: "iris", staleness_days: null, max_gap_days: 400 }),
    ]);
  });

  it("source absente de la lecture = en retard (jamais de « ok » par omission)", () => {
    const v = evaluateCronLiveness(allFresh().filter((r) => r.source !== "dvf"));
    expect(v.status).toBe("error");
    expect(v.overdue).toEqual([
      {
        source: "dvf",
        staleness_days: null,
        max_gap_days: 45,
        last_success_at: null,
        last_attempt_status: null,
      },
    ]);
    expect(evaluateCronLiveness([]).overdue).toHaveLength(INGEST_SOURCES.length);
  });

  it("ignore data_age_days : une source tarie dont le cron tourne reste ok", () => {
    const rows = allFresh().map((r) =>
      r.source === "cds" ? { ...r, data_age_days: 120, last_data_change_at: "2026-08-01" } : r,
    );
    expect(evaluateCronLiveness(rows).status).toBe("ok");
  });

  it("DVF : le seuil est celui du cron mensuel (45), pas celui de la donnée (230)", () => {
    expect(evaluateCronLiveness(allFresh({ dvf: 60 })).status).toBe("error");
  });
});

describe("âge négatif", () => {
  it("-1 (décalage d'horloge de quelques ms, arrondi par Math.floor) = fraîche", () => {
    expect(evaluateCronLiveness(allFresh({ finess: -1 })).status).toBe("ok");
  });

  it("< -1 (plus d'un jour dans le futur) = en retard, pas fraîche", () => {
    const v = evaluateCronLiveness(allFresh({ finess: -2 }));
    expect(v.status).toBe("error");
    expect(v.overdue.map((o) => o.source)).toEqual(["finess"]);
    expect(describeOverdueSource(v.overdue[0] as OverdueSource)).toContain("dans le futur");
  });
});

describe("describeOverdue / describeOverdueSource", () => {
  it("nomme chaque source, avec la dernière tentative, sans dire « cron muet »", () => {
    const v = evaluateCronLiveness(allFresh({ ameli_ps: 20, finess: null }));
    const msg = describeOverdue(v.overdue);
    expect(msg).toContain("finess : aucun succès connu (dernière tentative : failed)");
    expect(msg).toContain(
      "ameli_ps : sans succès depuis 20 j, seuil 14 j (dernière tentative : success)",
    );
    expect(msg).not.toContain("muet");
  });

  it("sans tentative connue : « aucun succès connu » seul", () => {
    const v = evaluateCronLiveness([]);
    expect(describeOverdueSource(v.overdue[0] as OverdueSource)).toBe(
      "finess : aucun succès connu",
    );
  });
});
