/**
 * Garde-fous de `vercel.json` et du plafond de fonctions du plan Hobby.
 *
 *  - Hobby refuse AU DÉPLOIEMENT un cron plus fréquent que quotidien : le
 *    déploiement échouerait, pas un test. On l'attrape ici.
 *  - Un cron dont le `path` ne pointe sur aucun fichier `api/` tournerait en
 *    404 chaque jour sans alerte.
 *  - Le crontab de la vigie vit dans `VIGIE_CRON_SCHEDULE` (le moniteur Sentry
 *    le reçoit) ET dans `vercel.json` (qui ne peut rien importer) : leur
 *    égalité est prouvée ici, sinon Sentry attendrait le signal à la mauvaise
 *    heure et crierait « manqué ».
 *  - Hobby plafonne à 12 fonctions ; chaque `api/*.ts` en est une, tests
 *    compris s'ils ne sont pas exclus par `.vercelignore` (incident PR #57).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VIGIE_CRON_PATH, VIGIE_CRON_SCHEDULE } from "./_lib/ingest-vigie.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

interface VercelConfig {
  functions?: Record<string, { maxDuration?: number }>;
  crons?: Array<{ path: string; schedule: string }>;
}

const config = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")) as VercelConfig;
const crons = config.crons ?? [];

/** Un champ crontab « figé » : un entier seul (ni `*`, ni liste, ni pas, ni plage). */
const isFixed = (field: string | undefined): boolean => /^\d+$/.test(field ?? "");

describe("vercel.json — crons", () => {
  it("chaque cron est au plus quotidien (minute et heure figées)", () => {
    expect(crons.length).toBeGreaterThan(0);
    for (const cron of crons) {
      const fields = cron.schedule.trim().split(/\s+/);
      expect(fields, cron.schedule).toHaveLength(5);
      expect(isFixed(fields[0]), `minute de ${cron.schedule}`).toBe(true);
      expect(isFixed(fields[1]), `heure de ${cron.schedule}`).toBe(true);
    }
  });

  it("chaque cron pointe sur un fichier api/ existant", () => {
    for (const cron of crons) {
      expect(cron.path).toMatch(/^\/api\/[a-z0-9-]+$/);
      expect(existsSync(join(root, `${cron.path.slice(1)}.ts`)), cron.path).toBe(true);
    }
  });

  it("le cron de la vigie a le crontab envoyé au moniteur Sentry", () => {
    const vigie = crons.filter((c) => c.path === VIGIE_CRON_PATH);
    expect(vigie).toEqual([{ path: VIGIE_CRON_PATH, schedule: VIGIE_CRON_SCHEDULE }]);
  });
});

describe("vercel.json — fonctions", () => {
  it("chaque entrée functions pointe sur un fichier existant", () => {
    for (const path of Object.keys(config.functions ?? {})) {
      expect(existsSync(join(root, path)), path).toBe(true);
    }
  });

  it("la vigie a une durée maximale déclarée", () => {
    expect(config.functions?.["api/vigie-ingestion.ts"]?.maxDuration).toBe(10);
  });
});

describe("plafond Hobby de 12 fonctions", () => {
  it(".vercelignore exclut les tests et les helpers de test", () => {
    const ignore = readFileSync(join(root, ".vercelignore"), "utf8")
      .split("\n")
      .map((l) => l.trim());
    expect(ignore).toContain("**/*.test.ts");
    expect(ignore).toContain("api/_lib/test-helpers.ts");
  });

  it("au plus 12 fichiers api/*.ts déployés (hors tests)", () => {
    const deployed = readdirSync(join(root, "api")).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    expect(deployed.length).toBeLessThanOrEqual(12);
  });
});
