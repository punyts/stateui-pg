import type { DatasetSetting, DatasetSettingStore, WorkspaceAppStore } from '@punyts/statenet/edge';
import { changeRecordJson, readRecordJson } from '@punyts/statenet-pg';
import type { Database, ObjectStore } from '@punyts/statenet-pg';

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

/** Where the record keeps a workspace's dataset settings, by the dataset's part */
export const datasetSettingsKey = (workspaceId: string): string => `${workspaceId}/settings/datasets.json`;

/** What `datasetSettingsKey` holds for one dataset */
interface StoredSetting {
    readonly rights: DatasetSetting['rights'];
    readonly requestDays: number;
    readonly updatedAt: string;
    readonly updatedBy?: string;
}

/**
 * What people using each workspace's apps may do to its datasets, by the dataset's part: one object of the record per
 * workspace (`datasetSettingsKey`, docs/design/statenet-persistence.md); the datasets' names are the part index's
 */
export class PgDatasetSettings implements DatasetSettingStore {
    constructor(
        private readonly db: Database,
        private readonly objects: ObjectStore
    ) {}

    partId(workspaceId: string, dataset: string): Promise<string | undefined> {
        return this.db.transaction(
            async (tx) => (await tx.query<{ id: string }>("SELECT id::text FROM part WHERE workspace_id = $1 AND kind = 'data' AND name = $2", [workspaceId, dataset])).rows[0]?.id,
            { workspaceIds: [workspaceId] }
        );
    }

    async settings(workspaceId: string): Promise<Map<string, DatasetSetting>> {
        const stored = (await readRecordJson<Record<string, StoredSetting>>(this.objects, datasetSettingsKey(workspaceId))) ?? {};
        const partIds = Object.keys(stored);
        if (partIds.length === 0) return new Map();
        const names = await this.db.transaction(
            async (tx) => (await tx.query<{ id: string; name: string }>("SELECT id::text, name FROM part WHERE workspace_id = $1 AND kind = 'data' AND id = ANY($2::uuid[])", [workspaceId, partIds])).rows,
            { workspaceIds: [workspaceId] }
        );
        return new Map(names.map((row) => [row.name, { rights: (stored[row.id] as StoredSetting).rights, requestDays: (stored[row.id] as StoredSetting).requestDays }]));
    }

    async set(workspaceId: string, partId: string, setting: DatasetSetting, at: Date, by: string | undefined): Promise<void> {
        await changeRecordJson<Record<string, StoredSetting>>(this.objects, datasetSettingsKey(workspaceId), (current) => ({
            ...current,
            [partId.toLowerCase()]: { rights: setting.rights, requestDays: setting.requestDays, updatedAt: at.toISOString(), ...(by !== undefined && { updatedBy: by }) }
        }));
    }
}
