# Changelog

## Unreleased
- **Prompt parts are read like the other parts.** The part read model lists `prompts`. Covered by the part tests.
- **Released bodies and dataset settings are in the record.** `PgReleasedBodies(db, objects)` keeps every body at
  `<workspace>/releases/<kind>/<id>/<version>.json` and only the newest per part in `part_release` (migration 0007);
  `PgDatasetSettings(db, objects)` keeps a workspace's settings at `<workspace>/settings/datasets.json`.
  `moveStateUiToRecord` moves both from the tables as they are, before 0007 clears the older bodies and drops
  `dataset_setting`. Breaking. Test: `src/parts/PgReleasedBodies.test.ts`.
- **Migration 0006 renames the look properties of stored apps.** `migrations/0006_property_renames.mjs` rewrites every
  node in the owners' state (each part namespace's top-level values, not `data`), the `part` read model and the
  released bodies in `part_release` to the names stateui-components now uses (`indicator`, `justify`, `variant:
  outline`, `rules`, `shape`, `iconPosition`, `textRole`, `canvasWidth`, `underline`, `titlePosition`), keeping key
  order and links, renaming `suggested` and a presentation's `components` too. Changed releases get their hash again
  and a part's `@version` stamp follows when it matched; state writes go through `PgStateStore` as the actor
  `migration`, so revisions move and views reload. An instance's overlay keyed by path, with no `component`, is left
  as it is. Tests: `src/migrations/propertyRenames.test.ts`.
- **The part kind `assets` replaces `icons`.** Breaking. `migrations/0005_assets.sql` deletes the `icons` parts, releases
  and embeddings, and the universal and images orgs' old component and dataset rows and releases (now their assets),
  and swaps the kind checks to `assets`; `PART_KINDS` follows. Covered by the suite, which migrates every test schema.
- **`knowledge_search` takes the archetype.** `archetype` reads that archetype's kinds unless `kinds` is given (a
  deck design and guide, a game the guide, an app every kind); `any` reads every kind and an unknown one is refused.
  Test: `src/knowledge/KnowledgeIndex.test.ts`.
- **The local model takes long texts a few at a time.** `localEmbedder` splits each call into runs of at most 16,384
  characters (each text counted up to 2,048, about the model's 512 tokens) times the run's length (`embeddingRuns`):
  32 short texts still run together, full-length ones 8 at a time. A run of 32 full-length texts needed over 1.5 GB on
  Linux and killed servers loading the guide's knowledge. Fix: test `src/embeddings/embedder.test.ts`.
- **The knowledge load can run alone across servers.** `KnowledgeIndex` takes an `exclusive` option that runs its load
  under a lock, so servers starting together load the corpus once and the others find it stored. Test: statenet-server's
  `src/server/search.test.ts`.
- **Knowledge search has a design kind.** `KNOWLEDGE_KINDS` adds `design` (design practice: colour, type, layout,
  screens, forms, writing, charts, accessibility, interaction, industry styles), and `knowledge_search`'s description
  says what the corpus holds and to search before planning an app, choosing a theme or designing a screen. Test:
  `src/knowledge/knowledgeIndex.test.ts`.
- **Knowledge search: `KnowledgeIndex`, `knowledgeTool` and `readKnowledgeCorpus`.** A product's corpus of passages
  (research, catalog entries, guide topics) goes into the new table `knowledge_chunk` (`migrations/0004_knowledge.sql`)
  once per corpus version and model, from the vectors shipped with it, embedding only the passages that have none, and
  older versions are removed. A search is hybrid: the nearest vectors and Postgres full text, merged by reciprocal rank.
  `knowledge_search` is the agent's tool over it (`query`, `kinds`, `limit`). Test: `src/knowledge/knowledgeIndex.test.ts`.
- **A dataset setting of `read`.** The baseline `0001_workspace.sql` lets `dataset_setting.bound_rights` be `read`
  (reset the database): people using the apps only read the dataset and change what record and field rights give them.
  Covered by statenet-server's `src/server/recordRights.test.ts`.
- **Licensed under Apache-2.0 instead of MIT.** Apache-2.0 is as permissive as MIT and adds a patent grant. Releases
  before this one remain under MIT.
- **Icon parts are stored.** The baseline `0001_workspace.sql` part-kind checks take `icons`, changed in place (a local database needs a reset). Covered by the existing parts tests.
- **Known vectors.** The baseline `0002_embeddings.sql` adds `known_embedding (model, source_hash, embedding)`
  (reset the database). `EmbeddingIndex`'s worker copies a known vector of its model and the text's hash instead of
  embedding the text; `loadKnownEmbeddings` and `exportKnownEmbeddings` read and write a seed's
  `KnownEmbeddingsFile`. Covered by `embeddings.test.ts` ("should copy the vector a seed shipped…").
- **Bundles in the part tables.** The baseline `0001_workspace.sql` adds `bundles` to the `kind` checks of `part`
  and `part_release` (reset the database); the read model takes the kind. Covered by the database tests.
- **`serve` left for the magnetic package.** Breaking: `@punyts/stateui-pg/serve`, `/testing`, the `stateui-pg` bin,
  `test:browser` and the dependencies on stateui-mcp, stateui-components and state-sync are gone; the composer, the
  CLI and the route tests are `@punyts/magnetic`. The index exports search: `Search`, `EMBEDDING_SOURCES`,
  `chatSource`, `similarTool`, `similarProcedure`, `SIMILAR_PROCEDURE` and `similarRequestOf`. Covered by
  magnetic's `src/server/search.test.ts`.
- **The view routes create themes from the theme org.** `viewRoutes.test.ts` makes themes from `zinc`, `material` and
  `nord`, the theme org's (docs/design/shared-themes.md).
- **Part notices and workspace locks stay in their schema.** The part channel is named per schema
  (`schemaChannel`) and `lockKey` uses `schemaLock`, so servers in other schemas of the database neither hear these
  notices nor wait on these locks. Fix: `partChanges.test.ts` heard other test files' notices, and the server tests
  timed out waiting on other files' seed locks in CI. Test: `src/parts/partChanges.test.ts`, the whole suite.
- **Route tests for the Code pane.** `src/serve/server/viewRoutes.test.ts`: the parts listed and one read with its
  Expanded; a screen written as edited (its title too, keys kept in order) and a stale revision refused; a refused
  write's problems at their paths with nothing written; the app's logic, a theme and a model written.
- **Route tests for the agent's workspaces.** `agent.test.ts`: a builder works in an org that keeps apps in the org,
  a member is refused, a role taken away ends it at the next call, and a `NodeClient` keeps its choice across starts.
- **Route tests for branch shares and concurrent mounts.** `src/serve/server/mounts.test.ts`: two mounts asked for
  at the same moment are both kept; `/edit/<id>/branches` shares a branch with a person of the org, lists it and
  revokes it, and refuses someone outside the org, a path that is no branch and a missing right.
- **Route tests for mounts.** `src/serve/server/mounts.test.ts`: `GET /edit/<id>/mounts` lists the layers lowest
  first and a branch shared with the person, `POST` mounts it on top (a second time refused), `/order` moves the
  person's state over it, `/<key>/remove` takes it off, and a revoked share shows as ended. `editor.browser.test.ts`
  measures the layers button in the Share corner.
- **Route tests for personas edited by value and for team defaults.** `agentRoutes.test.ts` ("should make, rename and
  delete a persona edited by value…") and `src/serve/server/teamDefaults.test.ts`: `?defaults=1` runs an org app's
  editor over the org's defaults only for someone who may edit it, a personal app ignores it, and a default the builder
  writes reaches a member's `$.defaults` live.
- **Settings, not preferences.** `serve` no longer passes a preference store: the edge keeps a person's
  settings in `<person>/settings` (statenet's docs/design/person-settings.md). `agentRoutes.test.ts` covers
  `/settings/person` (mode and language, a persona per device in its cookie, refused values and names) and the
  settings stream.
- **Magnetic's settings left the options.** The service's name, the beta's places, the amounts to buy, the server
  orgs' names and the privacy contact are the system owner's dataset (statenet's `Settings`), edited on Admin,
  Settings. Breaking: `EDGE_OPERATOR`, `EDGE_CONTACT_EMAIL`, `EDGE_TOP_UPS`/`--top-ups` and
  `EDGE_ALLOWANCE_USERS`/`--allowance-users` are gone; the seeded beta takes its places and org name from the seed's
  settings; the server orgs are made by `kind`. Tests: `src/serve/options.test.ts`, `server/admin.test.ts`,
  `server/beta.test.ts`, `billing/billing.test.ts`, `server/feedback.test.ts`, `server/publicOrigins.test.ts`,
  `mail/mail.test.ts`.
- **`stateui-pg serve`, the browser edge over Postgres** (docs/design/statenet-seed.md, stage 5c). Magnetic's
  composer and CLI moved here as `@punyts/stateui-pg/serve`: `pgEdgeBackend` (the edge's stores from statenet-pg and
  this library's workspace tables, the node's storage, search, the component library), `chromiumAgentBrowsers` (the
  agent's browser over stateui-mcp's `SharedChromium` and `BrowserPreview`), `startPgEdge` and the `stateui-pg` bin
  (`serve`, `migrate`, `import`, `reindex`, `feedback`, `aggregate`, `relay-certificate`). Search moved here
  (`src/search`). `@punyts/stateui-pg/testing` has `edgeTestDatabase` and `roleDatabases`. Breaking: the
  environment is `EDGE_*` (was `MAGNETIC_*`), and `EDGE_MAIL_SERVICE` is needed with `EDGE_MAIL_FROM`. Magnetic's
  route tests moved to `src/serve/**/*.test.ts` (over HTTP), its browser tests to `npm run test:browser`; the new
  `options.test.ts` case "should take the mail sender with the name the emails give the service".
- **The advisory locks report as `stateui-pg.lock`** (was `magnetic.lock`). Test:
  `src/serve/storage/workspace/reporting.test.ts`.
- **Depends on statenet instead of stateui-mcp** (docs/design/statenet-seed.md, stage 5b). The StateUI types and
  services it used (`createStatenetParts`, the release and instance ports, the state addresses) are
  `@punyts/statenet/stateui` now. Covered by the existing suite.
- **Released bodies are kept in `part_release`.** `PgReleasedBodies` implements stateui-mcp's `ReleasedBodies`: one
  row per owner, kind, part id and version with its name, hash, base and body (`json`), inserted once (`ON CONFLICT DO
  NOTHING`) under row-level security. The baseline changed: reset the database. Test:
  `src/parts/PgReleasedBodies.test.ts`.
- **A part's row names who last changed it.** `part.updated_by` is the actor of the newest change of the save that
  wrote the row (`NamespaceSave.changes`): a person's or agent's id, null for the node's own logic; a save without
  changes keeps it. The baseline changed: reset the database. Test: `src/parts/partChanges.test.ts` ("should keep who
  made a part's newest change…").
- **The part workspace keeps only parts** (docs/design/statenet-seed.md, stage 1). Breaking: the file tables
  (`app_file`, `app_file_content`, `preview_error`) moved to Magnetic's baseline; row-level security covers
  `part` alone. The part read model keeps a part's state without `@part`, and a dataset's
  without its records (`partReadModel`). Tests:
  `src/roles.test.ts`, `src/embeddings/records.test.ts`, `src/parts/partChanges.test.ts`.
- **Fix: the embeddings test counts only its own schema's HNSW index.** It counted `embedding_hnsw_*` indexes in every
  schema of the shared database, so a development database with its own index failed it. Test:
  `src/embeddings/embeddings.test.ts` ("should compare only vectors of the search's model…").
- **An owner's test run is removed with its app and never embedded** (docs/design/stateui-test-runs.md). `removeApp`
  removes `<owner>/apps/<appId>.test` beside every person's instance; a save of a test run's state queues no
  embedding, and neither does a model change or `queueAllRecords`, so its copies of datasets cost nothing. Tests:
  `src/workspace/workspaceStorage.test.ts` (removeApp), `src/embeddings/records.test.ts` ("should queue nothing for a
  test run's copy of a dataset").
- **Person records and instances are the person's** (docs/design/person-state.md). Breaking. `PERSONA_RECORD_SOURCE`
  and `personaRecordSource` are `PERSON_RECORD_SOURCE` (value `person-record`) and `personRecordSource`;
  `SimilarPlace` names `person` (an owner id), and a binding with `scope: "person"` searches that person's records.
  `pgWorkspaceStorage(...).instances(person)` and `txInstances(tx, workspaceId, person)` take the person's owner id:
  the owner's own instances are `instances(<owner id>)`, with no `default`. Databases are reset, not migrated: the
  migrations are unchanged, and a `persona-record` row of an old database is not searched. Tests:
  `src/embeddings/records.test.ts`, `src/workspace/workspaceStorage.test.ts`.
- **A dataset's records are stored in its namespace** (docs/design/statenet-requests.md, R3a). Breaking. `pgWorkspaceStorage` gives `datasets`, the namespace store; `importPart` puts a data part without its records and, when the part was new, saves the records as the namespace `<owner>/data/<dataset>` at revision 1 (`PgPartRepository.put` now says whether it inserted). `txSeedDataset` does the same in an open transaction. Record embeddings follow: a dataset record's source id is `<owner>/data/<dataset>/<key>`, a namespace save queues the fields that changed (`queueNamespaceRecordChanges`), a model change or a dataset moved to another model queues every record in its namespace, `recordSource` reads the record's row and `queueAllRecords` and `RecordSimilarity` use the namespace. Tests: `src/embeddings/records.test.ts`, `src/workspace/workspaceStorage.test.ts` ("should keep an imported dataset's records in its namespace, and import it only once").
- **`PgEpochStorage` keeps a namespace's serial and requests, and lists the pending ones** (docs/design/statenet-requests.md, R2). Migration `0010_requests.sql` adds `namespace_head.serial` and `requests` and the table `pending_request` (address, id, workspace, owner, subject, at, until; no values), with row-level security by workspace. `save` writes both on the head and keeps `pending_request` in its transaction; `load` returns them; `remove` clears them. `STATE_TABLES` lists `pending_request`, so an app server with `readOnlyState` only reads it. Test: `src/state/directory.test.ts` ("should keep the serial and requests on the head, list the pending ones without values, and write a save that takes no revision").
- **`PgEpochStorage.save` writes nothing for a save that landed already under the head's epoch** (docs/design/statenet-network.md, S8). Such a save is one sent again (`isResave`: a lower revision, or the same revision and a serial no higher); before, it rewrote every row and ran `onSave` (queueing embeddings), and one with an older revision took the state back. A save at the same revision with a higher serial (a `$.server` write, a request) is written. Tests: `src/state/directory.test.ts` ("should write nothing for a save at or below the revision that landed under its epoch, and write the next one", and the serial test above).
- **`PgUiFileStore.open` reads a range of a file.** With a `ByteRange` it selects `substring(bytes from … for …)`, so only the range leaves the database, for `/paths`' byte ranges. Test: `src/workspace/workspaceStorage.test.ts` ("should open a range of a file, cut in the database, and the whole file without one").
- **`pgWorkspaceStorage` removes every persona's instance of a deleted app.** `removeApp(appId)` removes each namespace `<owner>/apps/<appId>` of the workspace whole, through the workspace's namespace store at its head's epoch (in Magnetic, the aggregate). Test: `src/workspace/workspaceStorage.test.ts` ("should remove every persona's instance of an app with removeApp, and keep the other apps'").
- **The aggregate's role lists relays in the directory, and no other node.** `migrations/0009_node_rows.sql` turns on row-level security for `statenet_node` with a policy that lets every role read and write every row as before; `grantAggregateRole` grants `INSERT`, `UPDATE` and `DELETE` on it and adds restrictive policies (`<role>_relays_insert`, `_update`, `_delete`) so that role writes only rows of `role = 'relay'`. `PgDirectory.remove` takes a node out at once. Tests: `src/db/roles.test.ts` ("should let the aggregate list, heartbeat and remove relays in the directory and no other node, while the server still writes every row"), `src/state/directory.test.ts` ("should take a node out at once with remove, and leave the others").
- **stateui-pg reports its migrations, queries, transactions, locks and part-change listener** (docs/design/reporting.md). Under `@punyts/core`'s default reporter, off unless a host turns them on: `stateui-pg.migrate` the migration lock taken, the pending count, a migration applied or failed (`owner`, `version`, `name`, `ms`); `stateui-pg.query` each query's `statement` and first `table`, `rows`, `ms` and whether it ran in a transaction, a failed one with its SQLSTATE `code` (guarded with `isReported`: off, one check per query); `stateui-pg.transaction` a transaction begun, committed (`queries`, `ms`) or rolled back (`code`), with its `workspaceIds`; `stateui-pg.lock` an advisory lock held, by the key's kind and the wait; `stateui-pg.changes` the part-change listener listening, a change heard, its connection lost and listening again. Never SQL parameters or an error's message. `@punyts/core` is a dependency now. Tests: `src/db/reporting.test.ts` ("should report migrations, queries, transactions and locks under stateui-pg.*, with names, counts and durations and no value", "should name a statement by its kind and first table, and nothing of its values").
