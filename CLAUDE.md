# stateui-pg and the browser edge

Postgres storage for StateUI servers, and `stateui-pg serve`, the browser edge over Postgres (it ran as Magnetic's
server until docs/design/statenet-seed.md stage 5c). This folder is its own git repo (`punyts/stateui-pg`) inside the
punyts workspace; read `../CLAUDE.md` first. The edge's routes, pages and agent service are statenet's
(`../statenet/src/edge/`); its stores are statenet-pg's (`../statenet-pg/src/edge/`); this library composes them
(`src/serve/backend.ts`) and runs them (`src/serve/cli.ts`). Design docs: `../docs/design/statenet-seed.md` (stage 5),
`magnetic-v1.md`, `magnetic-postgres.md`, `magnetic-hosting.md`, `magnetic-m8.md`, `magnetic-beta.md`.

## Run it locally (from the workspace root)
1. `npm run db`: Postgres in Docker on `127.0.0.1:5433` (start Docker Desktop first).
2. `npm run edge:build` after changing the edge or a library it uses: the server runs from `dist/`.
3. Then one of:
   - `npm run edge:beta`: the beta as the host runs it (`docker/beta.dev.env`), seeded with people to sign in as.
   - `npm run edge:beta-full`: the same with all places taken.
   - `npm run edge`: no beta; dev users alice and bob. `npm run edge:dev` builds the UI libraries first.
   - `npm run edge:live`: the real Claude API, with `ANTHROPIC_API_KEY` from the workspace `.env`. Costs money.
4. Open `http://127.0.0.1:4300/`, never `localhost`: the sign-in cookie and redirects are on the origin it listens on.

All of these use `--migrate`, `--mock-provider` and, except `live`, `--mock-agent`. `npm run db:reset` deletes the
local database volume. The seeded beta's people are `src/serve/testing/betaPersonas.ts`; the seed runs on every start
and only adds what is missing.

## Tests
- `npm test`: unit and route tests over HTTP (`src/**/*.test.ts`, `maxWorkers: 4`). Database tests use
  `edgeTestDatabase()` (`src/serve/testing/testDb.ts`); `roleDatabases` runs as the hosted roles.
- `npm run test:browser`: `src/serve/server/*.browser.test.ts` in Chromium (`editor.browser.test.ts` fails since
  before stage 5c).
- The Playwright suite is the workspace's `e2e/` (`npm run e2e`, `npm run e2e:typecheck`): `e2e/server.mjs` starts
  the edge from this library's `dist`. CI is the workspace's `.github/workflows/ci.yml`.
- Known slow under load (pass alone): `appRole`, `startEdge`, `writeTokens`, `sitePages`, `statenet`, `scim`, `admin`,
  `providerSignIn`, `agentRoutes`, `partChanges`.

## Code
- Options: `src/serve/options.ts` parses flags and `EDGE_*` variables; update `HELP_TEXT`, `options.test.ts` and the
  README with a new one. Development-only switches (dev users, HTTP providers, `--mock-agent`, `--seed`) refuse a
  non-loopback host. The deploy writes the env in `../infra/aws/host-deploy.sh`; a renamed variable changes there and
  in `../docker/*.compose.yml` in the same commit.
- Routes are statenet's `src/edge/server/<x>Routes.ts`, chained in `startEdge.ts`; they reach storage only through
  `EdgeBackend` (`src/edge/server/backend.ts`), so statenet imports no Postgres code and not stateui-mcp.
- Pages are StateUI apps of the system seed (owner 1, `statenet/seed/1`, built by stateui-mcp's `npm run system:build`),
  served by statenet's `src/edge/pages/SeedPages.ts` and `src/edge/http/appPage.ts`; a person's editor is
  `PersonPages`. The editor's page scripts and their contracts are `src/edge/http/` and `src/edge/pages/contracts.ts`.
- Text: statenet's `src/edge/http/text.ts` has `EN` and `DE`/`FR`/`ES` typed against it. Admin pages are English only.
- Database: the edge's tables are statenet-pg's `edge-migrations/`; StateUI's workspace tables (parts, embeddings,
  preview errors, dataset settings) are this library's `migrations/`. Only the workspace tables have row-level
  security; a new workspace-scoped table copies that policy and is queried through `db.transaction(…, {
  workspaceIds })`. While there are no users a schema change edits the baseline and the database is reset.
- Generate UUIDs in code (`randomUUID()`), not in SQL. Logging goes through the reporter; never log secrets, prompts
  or provider response bodies.
- The logo is statenet's `src/edge/http/logo.ts` (its art in the magnetic repo's `brand/`, archived in
  `../punyts-archive/magnetic/`). The service's name, the beta's places, the amounts to buy, the server orgs' names and
  the privacy contact are settings: the system owner's dataset `settings`, edited on Admin, Settings (statenet's
  `src/edge/settings/Settings.ts`).
