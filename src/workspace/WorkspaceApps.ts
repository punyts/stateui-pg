import type { DatasetSetting, DatasetSettingStore, WorkspaceAppStore } from '@punyts/statenet/edge';
import type { Database } from '@punyts/statenet-pg';

/** StateUI's tables that hold a workspace's rows, by `workspace_id`, in the order an org's deletion empties them */
export const STATEUI_WORKSPACE_TABLES: readonly string[] = ['embedding_job', 'embedding', 'preview_error', 'part'];

/** StateUI's tables whose rows belong to one app, by `workspace_id` and `app_id`: they move with the app */
export const STATEUI_APP_TABLES: readonly string[] = ['preview_error'];

/** What an org's export holds of StateUI's tables: its parts, with `$1` the workspace */
export const STATEUI_WORKSPACE_EXPORTS: ReadonlyArray<{ readonly key: string; readonly sql: string }> = [
    { key: 'parts', sql: 'SELECT kind, id, name, revision, body, created_at, updated_at FROM part WHERE workspace_id = $1 ORDER BY kind, name' }
];

/** The apps workspaces hold (`part` of kind `apps`), read in transactions scoped to the workspaces */
export class PgWorkspaceApps implements WorkspaceAppStore {
    constructor(private readonly db: Database) {}

    holding(appId: string, workspaceIds: readonly string[]): Promise<string[]> {
        if (workspaceIds.length === 0) return Promise.resolve([]);
        return this.db.transaction(
            async (tx) =>
                (await tx.query<{ workspace_id: string }>("SELECT workspace_id::text FROM part WHERE kind = 'apps' AND id::text = $1 AND workspace_id = ANY($2::uuid[])", [appId.toLowerCase(), workspaceIds])).rows.map(
                    (row) => row.workspace_id
                ),
            { workspaceIds }
        );
    }

    appIds(workspaceId: string): Promise<string[]> {
        return this.db.transaction(async (tx) => (await tx.query<{ id: string }>("SELECT id::text FROM part WHERE workspace_id = $1 AND kind = 'apps'", [workspaceId])).rows.map((row) => row.id), {
            workspaceIds: [workspaceId]
        });
    }

    hasApp(workspaceId: string, appId: string): Promise<boolean> {
        return this.db.transaction(async (tx) => (await tx.query("SELECT 1 FROM part WHERE workspace_id = $1 AND kind = 'apps' AND id::text = $2", [workspaceId, appId])).rows.length > 0, {
            workspaceIds: [workspaceId]
        });
    }

    async appNames(appIds: readonly string[], workspaceIds: readonly string[]): Promise<Map<string, string>> {
        return new Map(
            await this.db.transaction(
                async (tx) => (await tx.query<{ id: string; name: string }>("SELECT id::text, name FROM part WHERE kind = 'apps' AND id::text = ANY($1::text[])", [appIds])).rows.map((row) => [row.id, row.name] as const),
                { workspaceIds }
            )
        );
    }
}

/** What people using each workspace's apps may do to its datasets (`dataset_setting`), by the dataset's part */
export class PgDatasetSettings implements DatasetSettingStore {
    constructor(private readonly db: Database) {}

    partId(workspaceId: string, dataset: string): Promise<string | undefined> {
        return this.db.transaction(
            async (tx) => (await tx.query<{ id: string }>("SELECT id::text FROM part WHERE workspace_id = $1 AND kind = 'data' AND name = $2", [workspaceId, dataset])).rows[0]?.id,
            { workspaceIds: [workspaceId] }
        );
    }

    async settings(workspaceId: string): Promise<Map<string, DatasetSetting>> {
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<{ name: string; bound_rights: 'write' | 'request' | 'read'; request_days: number }>(
                        "SELECT p.name, s.bound_rights, s.request_days FROM dataset_setting s JOIN part p ON p.workspace_id = s.workspace_id AND p.id = s.part_id AND p.kind = 'data' WHERE s.workspace_id = $1",
                        [workspaceId]
                    )
                ).rows,
            { workspaceIds: [workspaceId] }
        );
        return new Map(rows.map((row) => [row.name, { rights: row.bound_rights, requestDays: row.request_days }]));
    }

    async set(workspaceId: string, partId: string, setting: DatasetSetting, at: Date, by: string | undefined): Promise<void> {
        await this.db.transaction(
            (tx) =>
                tx.query(
                    `INSERT INTO dataset_setting (workspace_id, part_id, bound_rights, request_days, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (workspace_id, part_id) DO UPDATE SET bound_rights = $3, request_days = $4, updated_at = $5, updated_by = $6`,
                    [workspaceId, partId, setting.rights, setting.requestDays, at, by ?? null]
                ),
            { workspaceIds: [workspaceId] }
        );
    }
}
