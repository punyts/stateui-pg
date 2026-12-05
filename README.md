# @punyts/stateui-pg

Postgres storage for StateUI servers, over `@punyts/statenet-pg` (the database, migrations, roles and the statenet's
state tables). It holds what a database-backed StateUI server keeps beside the state;
`@punyts/magnetic` serves the browser edge over it:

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
- Search: `Search` (apps, parts, records and chats over the embeddings), `EMBEDDING_SOURCES`, and logic's and the
  agent's `similar` (`similarProcedure`, `similarTool`).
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
| `stateui-pg.changes` | listening to part changes, a change heard (`workspaceId`, `kind`, `name`), the connection lost and listening again |

## Develop

```bash
npm run build
npm test              # needs the test database (above)
```

The search route tests are magnetic's (`src/server/search.test.ts`): they need the whole edge.
