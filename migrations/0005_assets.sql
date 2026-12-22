-- Assets replace icons as a part kind (docs/design/assets.md): icons, 2D shapes, 3D props and figures, images and clips
-- are one kind, `assets`, stored at `<owner>/asset/<name>`. The rows and vectors of the icon kind go: an icon's namespace
-- is no longer a part, and the seed owners' icons come back as assets when their seeds update (a seed owner's update
-- empties the parts its seed no longer holds). A person's own icon parts are left in their namespaces, unread.

DELETE FROM embedding WHERE source_kind = 'part' AND source_id LIKE 'icons/%';
DELETE FROM embedding_job WHERE source_kind = 'part' AND source_id LIKE 'icons/%';
DELETE FROM part WHERE kind = 'icons';
DELETE FROM part_release WHERE kind = 'icons';

-- The universal org (owner 6) held its shapes, props and figures as components and its clips as data, and the images
-- org (owner 8) its images as data: all of them are assets now. Their rows, releases and vectors go, so the library
-- serves each once, as an asset; the universal org's showcase board stays a component.
DELETE FROM embedding WHERE source_kind = 'part' AND workspace_id IN ('00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008')
    AND source_id IN (SELECT kind || '/' || id FROM part WHERE workspace_id IN ('00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008') AND kind IN ('components', 'data') AND name <> 'shape-showcase-board');
DELETE FROM embedding_job WHERE source_kind = 'part' AND workspace_id IN ('00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008')
    AND source_id IN (SELECT kind || '/' || id FROM part WHERE workspace_id IN ('00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008') AND kind IN ('components', 'data') AND name <> 'shape-showcase-board');
DELETE FROM part WHERE workspace_id IN ('00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008') AND kind IN ('components', 'data') AND name <> 'shape-showcase-board';
DELETE FROM part_release WHERE workspace_id IN ('00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008') AND kind IN ('components', 'data') AND name <> 'shape-showcase-board';

ALTER TABLE part DROP CONSTRAINT part_kind_check;
ALTER TABLE part ADD CONSTRAINT part_kind_check
    CHECK (kind IN ('apps', 'themes', 'logic', 'models', 'references', 'lenses', 'data', 'components', 'patterns', 'assets', 'bundles'));
ALTER TABLE part_release DROP CONSTRAINT part_release_kind_check;
ALTER TABLE part_release ADD CONSTRAINT part_release_kind_check
    CHECK (kind IN ('apps', 'themes', 'logic', 'models', 'references', 'lenses', 'data', 'components', 'patterns', 'assets', 'bundles'));
