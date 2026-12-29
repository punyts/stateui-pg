-- Released bodies and dataset settings are kept in the record (docs/design/statenet-persistence.md, "Beside the
-- namespaces"): <workspace>/releases/<kind>/<id>/<version>.json and <workspace>/settings/datasets.json. statenet-server
-- writes them there before it applies this migration (`moveStateUiToRecord`). A row here lists each version, and keeps
-- the body of the newest version of each part, which search reads; an older version's body is read from the record.
ALTER TABLE part_release ALTER COLUMN body DROP NOT NULL;
UPDATE part_release r SET body = NULL
 WHERE r.version <> (SELECT n.version FROM part_release n WHERE n.workspace_id = r.workspace_id AND n.kind = r.kind AND n.id = r.id ORDER BY n.released_at DESC, n.version DESC LIMIT 1);
DROP TABLE dataset_setting;
