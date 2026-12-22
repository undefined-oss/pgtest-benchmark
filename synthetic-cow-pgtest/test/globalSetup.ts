import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestProject } from "vitest/node";
import type { PgTestContext } from "./support/pgtest.d.ts";

// Mirrors the services in docker-compose.yml (ports and credentials must match). The stack and
// the migrated template come up beforehand with `nub run test:setup` (db up → migrate → pgtest up:
// pgtest pre-creates its initial clone pool at startup, so the template must already be migrated).
const HOST = "127.0.0.1";
const PGTEST_PORT = 6432;

export default async function setup(project: TestProject) {
  await waitForPgtest(HOST, PGTEST_PORT);
  const context: PgTestContext = { host: HOST, port: PGTEST_PORT };
  project.provide("pgtest", context);
}

// `compose up --wait` only guarantees pgtest is *running* (the image ships no healthcheck
// tools); an accepted TCP connection proves the postgres-protocol listener is up.
async function waitForPgtest(host: string, port: number) {
  for (let attempt = 0; ; attempt++) {
    if (await canConnect(host, port)) return;
    if (attempt >= 60) throw new Error(`pgtest at ${host}:${port} did not come up`);
    await sleep(500);
  }
}

function canConnect(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
