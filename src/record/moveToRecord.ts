import { report } from '@punyts/core';
import { changeRecordJson, hasTable, keepRecordJson } from '@punyts/statenet-pg';
import type { Database, ObjectStore } from '@punyts/statenet-pg';
import { releaseKey } from '../parts/PgReleasedBodies.js';
import { datasetSettingsKey } from '../workspace/WorkspaceApps.js';

/** What `moveStateUiToRecord` wrote */
export interface MovedStateUi {
    readonly releases: number;
    readonly settings: number;
}

/**
 * Writes what StateUI's tables keep from before the record (docs/design/statenet-persistence.md, "The move") to it,
 * read from the tables as they are: every released body (`releaseKey`) and every dataset setting
 * (`datasetSettingsKey`). Each workspace with an owner, a release or a setting is read in its own transaction. Does
 * nothing on a database without `dataset_setting` (new, or moved already). Run before the migration that clears the
 * older bodies and drops the settings' table (stateui-pg 0007). Safe to run again
 */
export async function moveStateUiToRecord(db: Database, objects: ObjectStore): Promise<MovedStateUi> {
    if (!(await hasTable(db, 'dataset_setting'))) return { releases: 0, settings: 0 };
    const workspaceIds = (await db.query<{ workspace_id: string }>('SELECT workspace_id::text FROM statenet_owner UNION SELECT workspace_id::text FROM part_release UNION SELECT workspace_id::text FROM dataset_setting')).rows.map((row) => row.workspace_id);
    let releases = 0;
    let settings = 0;
    for (const workspaceId of workspaceIds) {
        await db.transaction(
            async (tx) => {
                // the releases are named first and each body read alone: a workspace's bodies together outgrow the database's memory
                const kept = (await tx.query<{ kind: string; id: string; version: string }>('SELECT kind, id::text, version FROM part_release WHERE workspace_id = $1 AND body IS NOT NULL', [workspaceId])).rows;
                for (const row of kept) {
                    const body = (await tx.query<{ body: unknown }>('SELECT body FROM part_release WHERE workspace_id = $1 AND kind = $2 AND id = $3 AND version = $4', [workspaceId, row.kind, row.id, row.version])).rows[0]?.body;
                    await keepRecordJson(objects, releaseKey(workspaceId, row.kind, row.id, row.version), body);
                }
                releases += kept.length;
                const rows = (
                    await tx.query<{ part_id: string; bound_rights: 'write' | 'request' | 'read'; request_days: number; updated_at: Date; updated_by: string | null }>(
                        'SELECT part_id::text, bound_rights, request_days, updated_at, updated_by::text FROM dataset_setting WHERE workspace_id = $1',
                        [workspaceId]
                    )
                ).rows;
                if (rows.length > 0) {
                    await changeRecordJson<Record<string, unknown>>(objects, datasetSettingsKey(workspaceId), (current) => {
                        const next: Record<string, unknown> = { ...current };
                        // a setting made in the record since wins over the table's
                        for (const row of rows)
                            next[row.part_id] ??= { rights: row.bound_rights, requestDays: row.request_days, updatedAt: row.updated_at.toISOString(), ...(row.updated_by !== null && { updatedBy: row.updated_by }) };
                        return next;
                    });
                    settings += rows.length;
                }
            },
            { workspaceIds: [workspaceId] }
        );
    }
    report('stateui-pg.record', 'Moved to the record', { releases, settings });
    return { releases, settings };
}
