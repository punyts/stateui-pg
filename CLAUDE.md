# stateui-pg

Postgres storage for the StateUI workspace services, over statenet-pg: the part read model and its change notices,
released bodies, StateUI's workspace tables, embeddings and search. This folder is its own git repo
(`punyts/stateui-pg`) inside the punyts workspace; read `../CLAUDE.md` first. The browser edge that runs over it is
the magnetic package (`../magnetic/`, `magnetic serve`); read `../magnetic/CLAUDE.md` for running it locally. Design
docs: `../docs/design/magnetic-postgres.md`, `statenet-seed.md` (stage 5).

## Tests
- `npm test`: unit and database tests (`src/**/*.test.ts`). They use statenet-pg's `createTestDatabase`.
- Search is tested through the edge, in magnetic (`src/server/search.test.ts`).

## Code
- StateUI's workspace tables (parts, released bodies, embeddings, preview errors, dataset settings) are this
  library's `migrations/` (`STATEUI_PG_MIGRATIONS`); the edge keeps its data in state and statenet-pg's `state_lookup`. Only the
  workspace tables have row-level security; a new workspace-scoped table copies that policy and is queried through
  `db.transaction(…, { workspaceIds })`. While there are no users a schema change edits the baseline and the
  database is reset.
- It depends on core, statenet and statenet-pg only: never on stateui-mcp, stateui-components or magnetic.
- Generate UUIDs in code (`randomUUID()`), not in SQL. Logging goes through the reporter.
