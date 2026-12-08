/**
 * Tests endpoint `/api/vigie-ingestion` — dead-man's switch des crons.
 *
 * `@sentry/node` est mocké (comme `api/_lib/sentry.test.ts`) pour observer le
 * check-in réellement remis au SDK ; `getDataFreshness` est mocké pour piloter
 * l'état d'`ingest_log` sans base.
 */

import * as Sentry from "@sentry/node";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INGEST_CADENCE,
  INGEST_SOURCES,
  type IngestFreshnessRow,
  type IngestSource,
  getDataFreshness,
} from "../src/storage/ingest-log.js";
import { __resetSentryForTesting } from "./_lib/sentry.js";
import handler, {
  VIGIE_MONITOR_CONFIG,
  VIGIE_MONITOR_SLUG,
  VIGIE_READ_TIMEOUT_MS,
  type VigieResponse,
  __resetVigieForTesting,
  isAuthorizedCronCall,
} from "./vigie-ingestion.js";

vi.mock("@sentry/node", () => {
  const scope = {
    setTag: vi.fn(),
    setContext: vi.fn(),
    setLevel: vi.fn(),
    setFingerprint: vi.fn(),
  };
  return {
    init: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    captureCheckIn: vi.fn(() => "check-in-id"),
    flush: vi.fn().mockResolvedValue(true),
    withScope: vi.fn((cb: (s: typeof scope) => void) => cb(scope)),
    __scope: scope,
  };
});

vi.mock("../src/storage/ingest-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/ingest-log.js")>();
  return { ...actual, getDataFreshness: vi.fn() };
});

type MockedResponse = VercelResponse & { statusCode: number; body: unknown; ended: boolean };

const SECRET = "s3cr3t-cron-value";
const AUTH = { authorization: `Bearer ${SECRET}` };

function makeReq(method: string, headers: Record<string, string> = AUTH): VercelRequest {
  return { method, headers, socket: {} } as unknown as VercelRequest;
}

function makeRes(): MockedResponse {
  const res: Partial<MockedResponse> = { statusCode: 0, body: undefined, ended: false };
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res as MockedResponse;
  });
  res.json = vi.fn((data: unknown) => {
    res.body = data;
    res.ended = true;
    return res as MockedResponse;
  });
  res.end = vi.fn(() => {
    res.ended = true;
    return res as MockedResponse;
  });
  return res as MockedResponse;
}

function rows(overrides: Partial<Record<IngestSource, number | null>> = {}): IngestFreshnessRow[] {
  return INGEST_SOURCES.map((source) => {
    const staleness = source in overrides ? (overrides[source] ?? null) : 1;
    return {
      source,
      last_success_at: staleness === null ? null : "2026-12-07T03:00:00.000Z",
      last_success_row_count: 1000,
      last_attempt_at: "2026-12-07T03:00:00.000Z",
      last_attempt_status: "success",
      staleness_days: staleness,
      last_data_change_at: null,
      data_age_days: null,
      expected_max_age_days: INGEST_CADENCE[source].maxAgeDays,
      cadence_hint: INGEST_CADENCE[source].hint,
    };
  });
}

async function call(
  method = "GET",
  headers: Record<string, string> = AUTH,
): Promise<MockedResponse> {
  const res = makeRes();
  await handler(makeReq(method, headers), res);
  return res;
}

const freshness = vi.mocked(getDataFreshness);

function bodyOf(res: MockedResponse): VigieResponse {
  return res.body as VigieResponse;
}

function scope(): { setFingerprint: ReturnType<typeof vi.fn>; setTag: ReturnType<typeof vi.fn> } {
  return (
    Sentry as unknown as {
      __scope: { setFingerprint: ReturnType<typeof vi.fn>; setTag: ReturnType<typeof vi.fn> };
    }
  ).__scope;
}

/** Appel qui se réclame du cron Vercel (en-tête documenté) avec un jeton donné. */
const CRON_CLAIM = { "x-vercel-cron-schedule": "0 7 * * *" };

describe("api/vigie-ingestion", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    __resetSentryForTesting();
    __resetVigieForTesting();
    vi.mocked(Sentry.init).mockClear();
    vi.mocked(Sentry.captureCheckIn).mockClear();
    vi.mocked(Sentry.captureMessage).mockClear();
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(Sentry.flush).mockClear();
    // `restoreAllMocks` (afterEach) efface `mockResolvedValue` : réarmé à chaque test.
    vi.mocked(Sentry.flush).mockResolvedValue(true);
    scope().setFingerprint.mockClear();
    scope().setTag.mockClear();
    freshness.mockReset();
    vi.stubEnv("SENTRY_DSN", "https://abc@o1.ingest.de.sentry.io/123");
    vi.stubEnv("SENTRY_ENVIRONMENT", "");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("CRON_SECRET", SECRET);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function expectNoSentryEffect(): void {
    expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  }

  it("méthode autre que GET/HEAD → 405, sans lecture ni check-in", async () => {
    const res = await call("POST");
    expect(res.statusCode).toBe(405);
    expect(freshness).not.toHaveBeenCalled();
    expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
  });

  it("HEAD → 200 sans corps, sans lecture ni check-in", async () => {
    const res = await call("HEAD");
    expect(res.statusCode).toBe(200);
    expect(res.ended).toBe(true);
    expect(res.body).toBeUndefined();
    expect(freshness).not.toHaveBeenCalled();
    expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
  });

  it("config du moniteur versionnée (slug, crontab, marge Hobby, UTC, seuils 1)", () => {
    expect(VIGIE_MONITOR_SLUG).toBe("ingestion-crons");
    expect(VIGIE_MONITOR_CONFIG).toEqual({
      schedule: { type: "crontab", value: "0 7 * * *" },
      checkinMargin: 120,
      maxRuntime: 5,
      timezone: "UTC",
      failureIssueThreshold: 1,
      recoveryThreshold: 1,
    });
  });

  describe("cron authentifié en production", () => {
    it("toutes sources à jour → check-in ok, aucun message, flush avant la réponse", async () => {
      freshness.mockResolvedValue(rows());
      const res = await call();

      expect(res.statusCode).toBe(200);
      expect(bodyOf(res)).toEqual({
        status: "ok",
        checked: INGEST_SOURCES.length,
        overdue: [],
        checkin: "sent",
        timestamp: expect.any(String),
      });
      expect(Sentry.captureCheckIn).toHaveBeenCalledTimes(1);
      expect(Sentry.captureCheckIn).toHaveBeenCalledWith(
        { monitorSlug: "ingestion-crons", status: "ok" },
        VIGIE_MONITOR_CONFIG,
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.flush).toHaveBeenCalledWith(4000);
    });

    it("une source en retard → check-in error + un message error nommant la source", async () => {
      freshness.mockResolvedValue(rows({ rpps: 50 }));
      const res = await call();

      const body = bodyOf(res);
      expect(body.status).toBe("error");
      expect(body.overdue.map((o) => o.source)).toEqual(["rpps"]);
      expect(Sentry.captureCheckIn).toHaveBeenCalledWith(
        { monitorSlug: "ingestion-crons", status: "error" },
        VIGIE_MONITOR_CONFIG,
      );
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      const [message, level] = vi.mocked(Sentry.captureMessage).mock.calls[0] ?? [];
      expect(message).toContain("rpps : sans succès depuis 50 j");
      expect(message).toContain("dernière tentative : success");
      expect(level).toBe("error");
      expect(scope().setFingerprint).toHaveBeenCalledWith(["ingest_vigie_overdue", "rpps"]);
      expect(scope().setTag).toHaveBeenCalledWith("ingest.source", "rpps");
    });

    it("deux sources en retard → deux messages aux fingerprints distincts, un seul check-in", async () => {
      freshness.mockResolvedValue(rows({ rpps: 50, ameli_ps: 20 }));
      await call();

      expect(Sentry.captureMessage).toHaveBeenCalledTimes(2);
      expect(scope().setFingerprint).toHaveBeenCalledWith(["ingest_vigie_overdue", "rpps"]);
      expect(scope().setFingerprint).toHaveBeenCalledWith(["ingest_vigie_overdue", "ameli_ps"]);
      expect(Sentry.captureCheckIn).toHaveBeenCalledTimes(1);
    });

    it("âge négatif (fin dans le futur) → en retard, check-in error", async () => {
      freshness.mockResolvedValue(rows({ finess: -1 }));
      const res = await call();
      expect(bodyOf(res).status).toBe("error");
      expect(Sentry.captureCheckIn).toHaveBeenCalledWith(
        { monitorSlug: "ingestion-crons", status: "error" },
        VIGIE_MONITOR_CONFIG,
      );
    });

    it("lecture en échec → status error + champ error, exception capturée, check-in error", async () => {
      freshness.mockRejectedValue(new Error("data_freshness: erreur lecture ingest_log: boom"));
      const res = await call();

      const body = bodyOf(res);
      expect(res.statusCode).toBe(200);
      expect(body.status).toBe("error");
      expect(body.error).toContain("boom");
      expect(body.checkin).toBe("sent");
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureCheckIn).toHaveBeenCalledWith(
        { monitorSlug: "ingestion-crons", status: "error" },
        VIGIE_MONITOR_CONFIG,
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("[france-data-mcp]"));
    });

    it("lecture qui ne répond pas → erreur « lecture trop lente » après le délai", async () => {
      vi.useFakeTimers();
      freshness.mockReturnValue(new Promise(() => {}));
      const pending = call();
      await vi.advanceTimersByTimeAsync(VIGIE_READ_TIMEOUT_MS + 1);
      const res = await pending;

      const body = bodyOf(res);
      expect(body.status).toBe("error");
      expect(body.error).toContain("lecture trop lente");
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureCheckIn).toHaveBeenCalledWith(
        { monitorSlug: "ingestion-crons", status: "error" },
        VIGIE_MONITOR_CONFIG,
      );
    });

    it("flush qui rend false → checkin flush_timeout + console.error", async () => {
      vi.mocked(Sentry.flush).mockResolvedValueOnce(false);
      freshness.mockResolvedValue(rows());
      const res = await call();
      expect(bodyOf(res).checkin).toBe("flush_timeout");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("flush Sentry incomplet"));
    });

    it("sans DSN → checkin sentry_disabled + console.error, statut toujours calculé", async () => {
      vi.stubEnv("SENTRY_DSN", "");
      freshness.mockResolvedValue(rows());
      const res = await call();

      expect(bodyOf(res).status).toBe("ok");
      expect(bodyOf(res).checkin).toBe("sentry_disabled");
      expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Sentry désactivé en production"),
      );
    });

    it("check-in qui lève → checkin failed, la réponse part quand même", async () => {
      vi.mocked(Sentry.captureCheckIn).mockImplementationOnce(() => {
        throw new Error("transport KO");
      });
      freshness.mockResolvedValue(rows());
      const res = await call();
      expect(res.statusCode).toBe(200);
      expect(bodyOf(res).checkin).toBe("failed");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("captureCheckIn failed"));
    });

    it("secret et en-tête comparés après trim (blancs de bord de la variable d'env)", async () => {
      vi.stubEnv("CRON_SECRET", ` ${SECRET}\n`);
      freshness.mockResolvedValue(rows());
      const res = await call();
      expect(bodyOf(res).checkin).toBe("sent");
    });
  });

  describe("hors production : aucun effet Sentry", () => {
    it("authentifié en preview, source en retard → skipped_non_production, zéro appel Sentry", async () => {
      vi.stubEnv("VERCEL_ENV", "preview");
      freshness.mockResolvedValue(rows({ rpps: 50 }));
      const res = await call();
      expect(bodyOf(res).status).toBe("error");
      expect(bodyOf(res).checkin).toBe("skipped_non_production");
      expectNoSentryEffect();
    });

    it("authentifié en preview, lecture en échec → zéro appel Sentry", async () => {
      vi.stubEnv("VERCEL_ENV", "preview");
      freshness.mockRejectedValue(new Error("boom"));
      const res = await call();
      expect(bodyOf(res).checkin).toBe("skipped_non_production");
      expectNoSentryEffect();
    });

    it("VERCEL_ENV absent (dev local) → skipped_non_production", async () => {
      vi.stubEnv("VERCEL_ENV", "");
      freshness.mockResolvedValue(rows());
      const res = await call();
      expect(bodyOf(res).checkin).toBe("skipped_non_production");
      expectNoSentryEffect();
    });

    it("CRON_SECRET absent hors production → non authentifié, aucune alerte", async () => {
      vi.stubEnv("CRON_SECRET", "");
      vi.stubEnv("VERCEL_ENV", "preview");
      freshness.mockResolvedValue(rows());
      const res = await call();
      expect(bodyOf(res).checkin).toBe("skipped_unauthenticated");
      expectNoSentryEffect();
    });
  });

  describe("authentification du cron (effets Sentry réservés)", () => {
    it("non authentifié en production, source en retard → verdict rendu, zéro effet Sentry", async () => {
      freshness.mockResolvedValue(rows({ rpps: 50 }));
      const res = await call("GET", {});
      const body = bodyOf(res);
      expect(res.statusCode).toBe(200);
      expect(body.status).toBe("error");
      expect(body.overdue).toHaveLength(1);
      expect(body.checkin).toBe("skipped_unauthenticated");
      expectNoSentryEffect();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("rpps"));
    });

    it("non authentifié en production, lecture en échec → status error, zéro effet Sentry", async () => {
      freshness.mockRejectedValue(new Error("boom"));
      const res = await call("GET", {});
      const body = bodyOf(res);
      expect(body.status).toBe("error");
      expect(body.error).toContain("boom");
      expect(body.checkin).toBe("skipped_unauthenticated");
      expectNoSentryEffect();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("lecture ingest_log impossible"),
      );
    });

    it.each([
      ["mauvais jeton de même longueur", { authorization: `Bearer ${"x".repeat(SECRET.length)}` }],
      ["jeton de longueur différente", { authorization: "Bearer court" }],
      ["secret sans le préfixe Bearer", { authorization: SECRET }],
      ["en-tête absent", {}],
    ])("%s, sans se réclamer du cron → non authentifié", async (_label, headers) => {
      freshness.mockResolvedValue(rows({ rpps: 50 }));
      const res = await call("GET", headers);
      expect(bodyOf(res).checkin).toBe("skipped_unauthenticated");
      expectNoSentryEffect();
    });

    it("isAuthorizedCronCall : en-tête non-string refusé, trim des deux côtés", () => {
      expect(isAuthorizedCronCall(undefined, SECRET)).toBe(false);
      expect(isAuthorizedCronCall([`Bearer ${SECRET}`], SECRET)).toBe(false);
      expect(isAuthorizedCronCall(`Bearer ${SECRET}`, SECRET)).toBe(true);
      expect(isAuthorizedCronCall(`  Bearer ${SECRET} `, ` ${SECRET}\n`)).toBe(true);
    });

    it.each([
      ["en-tête x-vercel-cron-schedule", { ...CRON_CLAIM, authorization: "Bearer faux" }],
      ["user-agent vercel-cron", { "user-agent": "vercel-cron/1.0", authorization: "Bearer faux" }],
      ["en-tête cron sans Authorization", { ...CRON_CLAIM }],
    ])(
      "se réclame du cron (%s) avec un jeton refusé → cron_auth_rejected, une seule alerte sur deux appels",
      async (_label, headers) => {
        freshness.mockResolvedValue(rows({ rpps: 50 }));
        const r1 = await call("GET", headers);
        const r2 = await call("GET", headers);
        expect(bodyOf(r1).checkin).toBe("cron_auth_rejected");
        expect(bodyOf(r2).checkin).toBe("cron_auth_rejected");
        expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
          expect.stringContaining("appel du cron Vercel refusé"),
          "error",
        );
        expect(scope().setFingerprint).toHaveBeenCalledWith(["ingest_vigie_cron_auth_rejected"]);
        const logs = errorSpy.mock.calls.filter((c) =>
          String(c[0] ?? "").includes("appel du cron Vercel refusé"),
        );
        expect(logs).toHaveLength(2);
      },
    );

    it("se réclame du cron avec un jeton refusé HORS production → non authentifié, rien", async () => {
      vi.stubEnv("VERCEL_ENV", "preview");
      freshness.mockResolvedValue(rows());
      const res = await call("GET", { ...CRON_CLAIM, authorization: "Bearer faux" });
      expect(bodyOf(res).checkin).toBe("skipped_unauthenticated");
      expectNoSentryEffect();
    });

    it("CRON_SECRET absent en production → cron_secret_missing, une seule alerte error sur deux appels", async () => {
      vi.stubEnv("CRON_SECRET", "");
      freshness.mockResolvedValue(rows({ rpps: 50 }));
      const r1 = await call();
      const r2 = await call();
      expect(bodyOf(r1).checkin).toBe("cron_secret_missing");
      expect(bodyOf(r2).checkin).toBe("cron_secret_missing");
      expect(Sentry.captureCheckIn).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
      // Seul effet Sentry permis : l'alerte systémique, une fois, niveau error.
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.stringContaining("CRON_SECRET absent"),
        "error",
      );
      expect(scope().setFingerprint).toHaveBeenCalledWith(["ingest_vigie_cron_secret_missing"]);
      const missingLogs = errorSpy.mock.calls.filter((c) =>
        String(c[0] ?? "").includes("CRON_SECRET absent"),
      );
      expect(missingLogs).toHaveLength(2);
    });

    it("la valeur de CRON_SECRET n'apparaît jamais dans la réponse", async () => {
      for (const headers of [AUTH, {}, { ...CRON_CLAIM }]) {
        freshness.mockResolvedValue(rows({ rpps: 50 }));
        const res = await call("GET", headers);
        expect(JSON.stringify(res.body)).not.toContain(SECRET);
      }
    });
  });

  it("la réponse n'expose aucune valeur d'environnement", async () => {
    freshness.mockResolvedValue(rows());
    const res = await call();
    expect(JSON.stringify(res.body)).not.toContain("sentry.io");
  });
});
