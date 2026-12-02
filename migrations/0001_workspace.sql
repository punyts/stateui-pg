-- A workspace's StateUI storage: the read model of its parts. Every
-- table carries the workspace id, and row-level security shows a transaction only the rows of the workspaces it set in
-- app.workspace_ids (Database.transaction({ workspaceIds })), through app_workspace_ids(), which @punyts/statenet-pg's
-- migrations make before these run.
--
-- StateUI's JSON is stored as json, never jsonb: key order is part of a StateUI value (it orders children, options and
-- the other keyed maps), and jsonb would sort the keys.

-- One part: a kind, a name unique within the kind, and its body. The id never changes, so a rename keeps it: its batch
-- saves the new name first, which moves the row of that id to it, and the emptied old name then finds no row of its own.
-- updated_by is who made the newest change of the part (a person or agent id, never a name), null for the node's own logic
CREATE TABLE part (
    workspace_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('apps', 'themes', 'logic', 'models', 'references', 'lenses', 'data', 'components', 'patterns')),
    id uuid NOT NULL,
    name text NOT NULL,
    revision integer NOT NULL CHECK (revision >= 1),
    body json NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    updated_by text,
    PRIMARY KEY (workspace_id, kind, id),
    CONSTRAINT part_name UNIQUE (workspace_id, kind, name)
);

-- The body of every version a part released (docs/design/statenet-library.md, "Released bodies"), by the part's id
-- and the version, so a release diffs against the body of the last one after a rename and any number of edits, and a
-- workspace reads the library's releases by version. A version is kept once and never replaced. The body is the
-- content without @version; base is the release a derived version merged from
CREATE TABLE part_release (
    workspace_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('apps', 'themes', 'logic', 'models', 'references', 'lenses', 'data', 'components', 'patterns')),
    id uuid NOT NULL,
    version text NOT NULL,
    name text NOT NULL,
    hash text NOT NULL,
    base text,
    body json NOT NULL,
    released_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, kind, id, version)
);

CREATE INDEX part_release_name ON part_release (workspace_id, kind, name);

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['part', 'part_release'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('CREATE POLICY workspace_rows ON %I USING (workspace_id = ANY (app_workspace_ids())) WITH CHECK (workspace_id = ANY (app_workspace_ids()))', table_name);
    END LOOP;
END
$$;
