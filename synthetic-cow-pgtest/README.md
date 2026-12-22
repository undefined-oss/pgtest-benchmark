# pgTest vs integreSQL — the pgTest half

Two repos, the same service, the same vitest suite — the only variable is the layer that gives
every test a fresh, migrated database:

| repo | test database layer |
| --- | --- |
| **this repo** | [pgTest](https://pgtest.dev) — clones the migrated template per test |
| [`synthetic-integresql`](../synthetic-integresql) | [integreSQL](https://github.com/allaboutapps/integresql) — leases pre-created clones of the migrated template from a pool |

Run `pnpm test` in both and compare wall time, per-test clone cost, infra footprint and
cold/warm behavior. Measured here (10-core macOS): 216 tests in ≈ 8 s on a warm stack; a
cold stack (fresh containers + template migration) adds a one-time ~10 s.

Stack: Hono · valibot · hono-openapi + Scalar · drizzle-orm (node-postgres) · TimescaleDB (PostgreSQL 18) · Polar SDK.

## The service under test

- CRUD `/customers` and `/customers/:customerId/billing-profile` (company info, usage limits, pricing).
- `POST /webhooks/usage-events` — batch ingestion (1..1000 events) into the `usage_events` hypertable. Dedup on the producer-owned `eventId` (global, any customer/time); partial acceptance (per-item `rejected` list). Requires `x-idempotency-id`: same key + same body within 72h replays the stored response (`Idempotent-Replayed: true`), different body → 422, still processing → 409 (`webhook_idempotency_keys` table).
- `GET /customers/:customerId/usage/current` — current UTC month totals + limit status from the billing profile.
- `GET /customers/:customerId/usage?start&end&bucket` — totals + `time_bucket` series (hour|day|week|month, ≤ 366 days).
- `POST /customers/:customerId/usage/sync` `{start,end}` — forwards unsynced events to Polar (`events.ingest`, `external_id` = eventId), then charges `syncedQuantity × pricePerUnitCents` with an off-session order (`orders.create` + `finalize`, product = `POLAR_PRODUCT_ID`); free plan / zero → no order. Retry-safe (`polar_synced_at`), every run audited in `usage_settlements`.
- `DELETE /customers/:id` settles the current month the same way before deleting the Polar mirror and the row; returns `200 {customerId, settlement}`.
- Domain invariants (customer, billing profile, usage event) are valibot schemas (`parseEntity` → 422 with flattened issues), normalizing input (trim, lowercase emails, uppercase country/currency).
- Bearer auth on every API route (`Authorization: Bearer $API_TOKEN`); `/health`, `/openapi`, `/docs` are public.
- Every endpoint validates with valibot and is described in the OpenAPI document (`/openapi`, UI at `/docs`, with the bearer security scheme).
- Customers are mirrored into Polar (`external_id` = our id) through a port; without `POLAR_ACCESS_TOKEN` a no-op adapter is used.
- Migrations: drizzle-kit generates SQL from the schema; TimescaleDB specifics (hypertable, indexes, columnstore policy) live in a hand-written custom migration. Enumerations are lookup tables (`customer_types`, `customer_statuses`, `billing_plans`) seeded in their migration, not PG enums.

## Run the app

`docker-compose.yml` only contains the vitest stack, so running the app needs a PostgreSQL 18
of your own — point `DATABASE_URL` at it:

```sh
nub install
cp .env.example .env.development
# any PostgreSQL 18 works, e.g.:
docker run -d --name metered-dev -p 5432:5432 \
  -e POSTGRES_USER=metered -e POSTGRES_PASSWORD=metered -e POSTGRES_DB=metered \
  timescale/timescaledb:2.29.2-pg18
nub run db:migrate     # applies ./drizzle/* (programmatic drizzle migrator)
nub run dev            # http://localhost:3000/docs
```

Env files are gitignored: `.env.development` holds the local defaults (copied from `.env.example`), `.env.local` overrides it — put your `POLAR_ACCESS_TOKEN` (and a real `API_TOKEN`) there.

### Try it

```sh
TOKEN=dev-token-change-me-please
curl -s -X POST localhost:3000/customers -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","name":"Ada","type":"individual"}'
# → {"id":"<customerId>",...}
curl -s -X POST localhost:3000/webhooks/usage-events -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'x-idempotency-id': batch-0001' \
  -d '[{"customerId":"<customerId>","eventName":"api_call","eventId":"evt-1","quantity":3}]'
# → {"received":1,"inserted":1,"duplicates":0,"rejected":[]}
curl -s localhost:3000/customers/<customerId>/usage/current -H "Authorization: Bearer $TOKEN"
curl -s "localhost:3000/customers/<customerId>/usage?start=2026-08-01T00:00:00Z&end=2026-09-01T00:00:00Z&bucket=day" -H "Authorization: Bearer $TOKEN"
curl -s -X POST localhost:3000/customers/<customerId>/usage/sync -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"start":"2026-08-01T00:00:00Z","end":"2026-09-01T00:00:00Z"}'
# → {"syncedEvents":1,"syncedQuantity":3,"charge":{"amountCents":...,"orderId":"..."},...}
```

## Project layout

```
src/
  index.ts                 bootstrap (env → container → app → serve)
  app.ts                   Hono app: routes, error handler, /openapi, /docs
  container.ts             composition root (manual DI)
  config/env.ts            valibot-validated environment
  shared/                  errors, http helpers (validate/describeRoute wrappers, error handler)
  infra/
    db/                    drizzle client, schema/*, migrate runner
    polar/                 Polar SDK client factory
  modules/
    customers/
      domain/              Customer aggregate + ports (repository, billing provider)
      infra/               drizzle repository, Polar adapter (+ no-op adapter)
      use-cases/<name>/    vertical slice: use-case.ts, schema.ts, route.ts
      routes.ts, schemas.ts, index.ts (module wiring)
    billing/               same shape for the BillingProfile aggregate
    usage/                 UsageEvent (hypertable) — ingestion webhook, current/range reports, Polar sync + charge
  shared/http/idempotency.ts  x-idempotency-id middleware (port) · infra/idempotency/ drizzle store
drizzle/                   migrations (generated + custom SQL)
```

## Tests (vitest + pgtest)

```sh
pnpm test            # pnpm test:setup + vitest run — or pnpm test:watch
```

- `vitest.config.ts` loads `.env.test` with Node's `process.loadEnvFile` (no dotenv) and forwards the keys to worker threads via `test.env`.
- `docker-compose.yml` is the vitest stack only: `timescale-test` — TimescaleDB 18 on `127.0.0.1:5434`, data dir on the container's regular (disk-backed) filesystem — no tmpfs, on purpose: `file_copy_method = clone` (`postgresql.conf`, wired in via `docker/initdb-include-pg-extra.sh`) needs a CoW-capable filesystem for reflink cloning — and tuned for throughput (`fsync=off`, `autovacuum=off`, `timescaledb.max_background_workers=0`, …) — plus `pgtest` on `127.0.0.1:6432`, which talks to it over a shared unix-socket volume. Ports and container names differ from the integresql sibling (pg `5433`, API `5050`) so both benchmark stacks can run side by side. The pgtest image comes exclusively from the `PGTEST_IMAGE` variable — pinned in `.env.test`, overridable from the shell (environment variables win over `--env-file`); there is no hardcoded fallback in the compose file, so bump the tag there.
- **Ordering matters with pgtest**: it pre-creates its initial clone pool (`PGTEST_POOL_INITIAL_SIZE: 16`) at startup, so its template must already be migrated. `pnpm test:setup` orders it — `test:db:up` for the database only → `test:db:migrate` (plain `node --env-file=.env.test src/infra/db/migrate.ts` against `DATABASE_URL` from `.env.test`) → `test:db:up` again to start pgtest. Every step is idempotent, so a warm stack makes the whole chain a fast no-op. A schema change on a warm stack needs `pnpm test:db:down` first (already-created clones keep the old template).
- `test/globalSetup.ts` (runs once): waits for the pgtest listener over TCP (the image ships no healthcheck tools) and provides `{ host, port }` to workers. Only serializable values cross the worker boundary.
- `test/support/database.ts` creates a UUID lease per test and connects to database `metered/<lease-id>`; pgtest creates the clone on connect. Release closes the test pool and calls `pgtest_release` through a shared client on the virtual `pgtest` control database; `test/setup.ts` closes that shared pool after each test file. Set `PGTEST_DATABASE_URL` to point tests at an external pgtest endpoint instead.
- `test/support/polar-mock.ts` — stateful in-memory double of the Polar endpoints we use (`/v1/customers/`, `/v1/events/ingest`, `/v1/orders/` + `/finalize`) served by an [MSW](https://mswjs.io) server. Local traffic (`http://127.0.0.1*`, `http://localhost*`) passes through; any other URL throws (`onUnhandledRequest: 'error'`).
- `test/support/api.ts` — `TestApi`: own DB clone + **own MSW server** + container wired exactly like dev (`createBillingProviderFromEnv` → real Polar SDK adapters with the fake credentials from `.env.test`) + in-process Hono app (`hono/testing` `testClient`, fully typed RPC, no listening port) + auth header. It implements `Symbol.asyncDispose` (closes MSW, releases the clone), so tests read:

```ts
it("creates a customer", async () => {
  await using api = await TestApi.start();
  const res = await api.client.customers.$post({
    json: { email: "ada@example.com", name: "Ada", type: "individual" },
  });
  expect(res.status).toBe(201);
  expect(api.polar.state.customers.size).toBe(1); // what Polar "received"
  expect(api.polar.requests[0]).toMatchObject({ method: "POST", url: "/v1/customers/" });
}); // MSW closed + clone released here, no beforeEach/afterEach
```

- Spec style: `describe('<feature>') › describe('GIVEN <precondition>') › it('WHEN <action> THEN <outcome>')`; bodies are Arrange / Act / Assert blocks separated by blank lines (no comments). Preconditions are created **through the API** with the `given*` helpers in `test/support/fixtures.ts`; raw SQL (`sql*` helpers) only for states the API cannot produce (idempotency row in flight / expired). Request payloads come from `test/factories/` (`customerBody`, `billingProfileBody`, `usageEventBody`, `usageBatch`, `reportQuery`, …), typed from the RPC client so they follow the API contract.
- Stress suite `test/test/parallel/` (8 files): 1000-event batches, 600+ event syncs, 100-way `Promise.all` fan-outs, idempotency/delete races, instance churn — the part that actually stresses the clone layer under parallelism. One live `TestApi` per spec (MSW shares one interceptor per worker thread); parallelism comes from worker threads. The suite found and fixed a dedup race (advisory lock per eventId in `insertMany`) and float drift in `syncedQuantity`.
- Failure injection per instance: `api.polar.use(http.post(`${api.polar.baseUrl}/v1/customers/`, () => HttpResponse.json({}, { status: 500 })))` — overrides die with the instance (`test/test/polar-failures.test.ts`).

## CI

Benchmarks live at the repository root: `.github/workflows/benchmark-pgtest.yml` (this
project) and `.github/workflows/benchmark-integresql.yml` (the sibling). They never run on
push or PR — they are executed on demand, dispatched from
[undefined-oss/pgTest](https://github.com/undefined-oss/pgTest) via a `benchmark`
repository-dispatch event (or manually from the Actions tab, where the image tag of the commit
being tested is a required input), on Blacksmith runners (`blacksmith-4vcpu-ubuntu-2404`).

The pgTest workflow benchmarks **three** pgtest images side by side — the last release,
main, and the commit being tested. All three are always required: provided by the dispatch
payload or by the manual run's required inputs, never defaulted or auto-resolved. They run as
a variant matrix over the same 3 shards + full suite. Each job brings its stack up untimed
(`pnpm test:setup`, with the variant image applied) and then measures the bare
`pnpm vitest run` under [hyperfine](https://github.com/sharkdp/hyperfine) — 1 untimed
pre-warm run + 5 timed runs. The same measured command is used in the integreSQL workflow, so
the comparison reflects only the isolation layer, not each repo's warm-up overhead. The tables
land in each job's summary and as `pgtest-hyperfine-<variant>-*` artifacts.

Every artifact name ends with the run's start timestamp (`…-20261126T152922Z`, identical across
all jobs of a run) and each hyperfine artifact ships a `meta.json` — run timestamp, tool,
variant, pgtest image, revision, run URL — so downloaded copies are self-describing and sort
cleanly for archival and analysis (e.g. loading into DuckDB on a custom server).

When the dispatch carries a PR number (the pgTest PR that triggered the benchmark), the
`report` job waits for the sibling IntegreSQL run of the same dispatch, then publishes a
single comparison comment on that PR with four columns — **IntegreSQL · PgTest last release ·
pgTest main · pgTest (commit being tested)** — tagged with the exact revisions it ran against
(pgtest image tags, benchmark suites commit) plus links to the runs, so every number is
traceable. The comment is keyed by a batch marker, so re-dispatching the same batch updates
it instead of duplicating it.

Type checking and the drizzle drift check run locally: `pnpm typecheck`, and
`pnpm drizzle-kit generate` producing an empty diff.

`VITEST_MAX_WORKERS` (number or percentage) overrides the `50%` default; the workflows pin `75%` (3 of 4 vCPUs). `TEST_PG_POOL_MAX` caps the pg pool per test database (each connection to a fresh clone is a cold backend).

## Migrations

```sh
nub run db:generate                       # diff schema → new SQL migration
nub run db:generate:custom -- --name xyz  # empty migration for hand-written SQL
nub run db:migrate
```
