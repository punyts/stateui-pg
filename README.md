# @punyts/stateui-pg

Postgres storage for StateUI servers, over `@punyts/statenet-pg` (the database, migrations, roles and the statenet's
state tables). It holds what a database-backed StateUI server keeps beside the state, and serves the browser edge
over it (Serve, below):

- `STATEUI_PG_MIGRATIONS`: this library's own tables (`migrations/`): `part`, the read model of the owner's parts, with
  workspace row-level security, and the embedding tables. Files and preview errors are Magnetic's tables.
- `workspaceSaves(options)` and `savePartRow`: what a workspace's `PgEpochStorage` runs in the transaction of every
  save. A namespace whose state has `@part` is the `part` row of that id, with the name its address ends in; one whose
  `@part` went removes the row of that id while it still has that name, so a rename (new name first) keeps the row.
  With `announceAs` each change of a part is announced to the other servers on the database (`announcePart`).
- `listenToPartChanges(db, nodeId, onNotice, { onResync })`: the part changes other servers announce, skipping this
  server's own, listening again after the connection is lost.
- `PgReleasedBodies(db)` (the `ReleasedBodies` of `@punyts/statenet/stateui`): the `part_release` table, the body of every version a part released by owner, kind, id and
  version (`json`), kept once and never replaced; each call sees only the owner it names, so every workspace reads the
  library's.
- `grantAggregateEmbeddings(db, role)`: the aggregate's rights on `part` and the embedding queue.
- Embeddings: `EmbeddingIndex` (the queue and search), `CatalogEmbeddings`, `RecordSimilarity`, and the source texts of
  parts and records; `localEmbedder` and `hashEmbedder`.

The test database is `PUNYTS_TEST_DATABASE_URL`, or the one `npm run db` starts in Docker
(`postgres://magnetic:magnetic@127.0.0.1:5433/magnetic`).

The design is `docs/design/magnetic-postgres.md` in the workspace. Postgres 16 or later with the `vector` extension
(`pgvector/pgvector:pg16`).

## Reporting

It reports to `@punyts/core`'s default reporter, off unless a host turns the categories on (`stateui-pg.*`, or
`PUNYTS_REPORT` in Magnetic and stateui-mcp). A report names statements, tables, ids, counts and durations, never SQL
parameters or an error's message (only its SQLSTATE).

| Category | Reports |
|---|---|
| `stateui-pg.migrate` | the migration lock taken (`ms` waited), how many are pending, a migration applied or failed (`owner`, `version`, `name`, `ms`) |
| `stateui-pg.query` | a query: `statement` (`SELECT`, `INSERT`, ...), its first `table`, `rows`, `ms`, `inTransaction`; a failed one with its `code` |
| `stateui-pg.transaction` | a transaction begun, committed (`queries`, `ms`) or rolled back (`code`), with its `workspaceIds` |
| `stateui-pg.lock` | an advisory lock held: the key's kind (`files`, `errors`) and the `ms` waited |
| `stateui-pg.changes` | listening to part changes, a change heard (`workspaceId`, `kind`, `name`), the connection lost and listening again |

## Serve

`@punyts/stateui-pg/serve` composes the browser edge of `@punyts/statenet/edge` over Postgres, and the
`stateui-pg` command runs it (it ran as Magnetic's server before; docs/design/statenet-seed.md, stage 5c):

- `pgEdgeBackend(db, { embedder, embedEveryMs, report, agentBrowsers })`: the edge's `EdgeBackend`. Its stores are
  statenet-pg's (`@punyts/statenet-pg/edge`) and this library's workspace tables; its node pieces are statenet-pg's
  (`PgAuthorityKeys`, `PgDirectory`, `aggregateStorage` with `workspaceSaves`, local claims, the part-change feed);
  search over the embeddings comes with an embedder (`Search`, `CatalogEmbeddings`, `RecordSimilarity`, the agent's
  `parts_search`, `chat_recall` and `data_similar`, logic's `similar`); the component library is
  `@punyts/stateui-components` (`componentLibrary()`).
- `chromiumAgentBrowsers()`: the agent's headless browsers, one Chromium (stateui-mcp's `SharedChromium`) with a
  context per workspace signed in as its agent, each preview a `BrowserPreview` over the workspace's hub.
- `startPgEdge(options)`: `startEdge` over `pgEdgeBackend`, with `database`, `embedder` and `agentBrowser` beside the
  edge's options; it answers the running edge with `database`, `index` and `similarity`.
- `stateui-pg [serve|migrate|import|reindex|feedback|aggregate|relay-certificate]`: the command line. `stateui-pg
  --help` lists every option. Its environment variables are `EDGE_*` (they were `MAGNETIC_*`), such as
  `EDGE_DATABASE_URL`, `EDGE_SECRET_KEY`, `EDGE_PUBLIC_ORIGIN`; `EDGE_MAIL_SERVICE` names the service in the emails
  and is needed with `EDGE_MAIL_FROM`. The service's name, the beta's places, the amounts of agent use to buy, the
  server orgs' names and the operator and privacy contact are not options: they are the system owner's dataset
  `settings`, which admins edit on Admin, Settings (`/admin/settings`).
- `@punyts/stateui-pg/testing`: `edgeTestDatabase()` and `roleDatabases(test)` (the hosted roles over a test schema).

From the workspace root: `npm run db`, `npm run edge:build`, then `npm run edge` (dev users alice and bob, the mock
provider and agent), `npm run edge:beta` (the beta as hosted, `docker/beta.dev.env`) or `npm run edge:live` (the
real Claude API with `ANTHROPIC_API_KEY` from the root `.env`). Open `http://127.0.0.1:4300/`.

## Develop

```bash
npm run build
npm test              # needs the test database (above); the edge's route tests run over HTTP (src/serve)
npm run test:browser  # the agent's browser and the editor in Chromium (src/serve/server/*.browser.test.ts)
```

The workspace's Playwright suite (`e2e/`, `npm run e2e` from the root) runs the edge from this library's `dist`.
