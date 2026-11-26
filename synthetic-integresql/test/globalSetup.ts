import { setTimeout as sleep } from "node:timers/promises";
import { IntegreSQLClient } from "@devoxa/integresql-client";
import type { TestProject } from "vitest/node";
import { createDb } from "../src/infra/db/client.ts";
import { runMigrations } from "../src/infra/db/migrate.ts";
import type { IntegreSqlContext } from "./support/integresql.d.ts";

// Mirrors the services in docker-compose.yml (ports and credentials must match),
// started beforehand with `nub run test:db:up`.
const HOST = "127.0.0.1";
const TIMESCALE_PORT = 5433;
const INTEGRESQL_PORT = 5050;

// Fixed hash: integresql answers 423 when the template already exists, so on a warm
// stack `initializeTemplate` is a no-op. A schema change then needs `nub run test:db:down`.
const TEMPLATE_HASH = "metered";

export default async function setup(project: TestProject) {
  const url = `http://${HOST}:${INTEGRESQL_PORT}`;
  const client = new IntegreSQLClient({ url });
  await waitForIntegresql(url);

  // Creates the schema once, inside the template every test database is cloned from.
  await client.initializeTemplate(TEMPLATE_HASH, async (templateConfig) => {
    const { db, pool } = createDb(
      client.databaseConfigToConnectionUrl({ ...templateConfig, host: HOST, port: TIMESCALE_PORT }),
    );
    try {
      await runMigrations(db);
    } finally {
      await pool.end();
    }
  });

  const context: IntegreSqlContext = { url, templateHash: TEMPLATE_HASH, host: HOST, port: TIMESCALE_PORT };
  project.provide("integresql", context);
}

// `compose up --wait` only guarantees integresql is *running* (it exposes no healthcheck HTTP
// endpoint); any response — even a 404 — proves the API is up, a refused connection does not.
async function waitForIntegresql(url: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url);
      await res.body?.cancel();
      return;
    } catch {
      if (attempt >= 60) throw new Error(`integresql API at ${url} did not come up`);
      await sleep(500);
    }
  }
}
