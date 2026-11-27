/**
 * The production compose is the only way settings reach the containers: a setting the compose
 * never passes cannot be changed in production, however SECRETS.md describes it. Keeps the
 * compose and the API's configuration in step.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const ENV_SOURCE = read("./env.ts");
const COMPOSE = read("../../../../infrastructure/docker/production/docker-compose.yml");

/** Computed from other settings after parsing; not inputs. */
const DERIVED = new Set(["ALLOWED_ORIGINS", "CONNECTORS_ALLOW_MOCKS"]);

const KEYS = [...ENV_SOURCE.matchAll(/^ {4}([A-Z][A-Z0-9_]{2,}):/gm)]
  .map((m) => m[1] as string)
  .filter((k) => !DERIVED.has(k));

const defaults = loadEnv({
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  SESSION_SECRET: "x".repeat(40),
  TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  IAM_BASE_URL: "http://localhost:3304/api/v1/iam",
  APP_URL: "http://localhost:3000",
}) as unknown as Record<string, unknown>;

describe("production compose and API settings", () => {
  it("found the settings to check", () => {
    expect(KEYS.length).toBeGreaterThan(50);
    expect(KEYS).toContain("SESSION_TTL_DAYS");
  });

  it("passes every setting the API reads", () => {
    const missing = KEYS.filter((k) => !new RegExp(`^\\s+${k}:`, "m").test(COMPOSE));
    expect(missing, `not passed by docker-compose.yml: ${missing.join(", ")}`).toEqual([]);
  });

  it("uses the same defaults as the code, so leaving a setting unset changes nothing", () => {
    const different: string[] = [];
    for (const key of KEYS) {
      const m = new RegExp(`^\\s+${key}: \\$\\{${key}:-([^}]+)\\}`, "m").exec(COMPOSE);
      const inCode = defaults[key];
      // Only scalar settings have a one-line default to compare (lists and objects are skipped).
      if (!m) continue;
      if (typeof inCode !== "string" && typeof inCode !== "number" && typeof inCode !== "boolean")
        continue;
      const text = String(inCode);
      if (text !== m[1]) different.push(`${key}: compose ${m[1]}, code ${text}`);
    }
    expect(different).toEqual([]);
  });
});
