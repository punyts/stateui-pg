import { isAppId, NamespaceUiInstanceRepository, userStateAddress } from '@punyts/statenet/stateui';
import type { AppFolderStore, OwnerNames, ServicesStorage } from '@punyts/statenet/stateui';
import type { WorkspaceNamespaces } from '@punyts/statenet/node';
import { PgStreamStore } from '@punyts/statenet-pg';
import type { Database } from '@punyts/statenet-pg';
import { PgReleasedBodies } from '../../../index.js';
import { PgUiErrorLog } from './PgUiErrorLog.js';
import { lockKey, workspaceDb } from './WorkspaceDb.js';
import type { WorkspaceDb } from './WorkspaceDb.js';

export interface PgWorkspaceStorageOptions {
    /**
     * Where the workspace's namespaces are saved: its parts, the part index, its datasets and every person's instances
     * (`StateWriter.forWorkspace`, the way to the aggregate, which keeps the `part` read model with each save)
     */
    readonly namespaces: WorkspaceNamespaces;
    /** The names owners go by in the addresses of their state (their numbers); their ids by default */
    readonly owners?: OwnerNames;
    /** The owner epoch this server holds an instance's address under */
    readonly epochOf?: (address: string) => number | undefined;
}

/** What an app keeps beside its part: its preview errors; removed with the app (its streams go with the collection) */
class PgAppFolderStore implements AppFolderStore {
    constructor(private readonly db: WorkspaceDb) {}

    async remove(appId: string): Promise<void> {
        if (!isAppId(appId)) return;
        const app = appId.toLowerCase();
        await this.db.transaction(async (tx) => {
            await lockKey(tx, `errors:${this.db.workspaceId}:${app}`);
            await tx.query('DELETE FROM preview_error WHERE workspace_id = $1 AND app_id = $2', [this.db.workspaceId, app]);
        });
    }
}

/**
 * One workspace's storage in Postgres, for `createServices({ storage })`: its namespaces (parts, datasets, instances)
 * through the aggregate, the bodies of released versions (`part_release`, the library's read by every workspace), the owner's stream store (stored media, `stream` and `stream_chunk`), preview errors, and what goes
 * with an app when it is deleted.
 * Every table adapter is made for this workspace and sets it on each transaction, so row-level security shows nothing
 * of any other
 */
export function pgWorkspaceStorage(db: Database, workspaceId: string, options: PgWorkspaceStorageOptions): ServicesStorage {
    const workspace = workspaceDb(db, workspaceId);
    const namespaces = options.namespaces;
    return {
        namespaces,
        instances: (person) => new NamespaceUiInstanceRepository(namespaces, (appId) => userStateAddress(person, appId, options.owners), options.epochOf),
        // The values of every state row of the workspace and its pending requests (which name records too), as the
        // collection counts the stream records in them: state only, no logs or heads
        streams: {
            store: new PgStreamStore(db, workspaceId),
            states: () =>
                db.transaction(
                    async (tx) => {
                        const nodes = await tx.query<{ value: unknown }>('SELECT value FROM state_node WHERE workspace_id = $1 AND value IS NOT NULL', [workspaceId]);
                        const requests = await tx.query<{ requests: unknown }>("SELECT requests FROM namespace_head WHERE workspace_id = $1 AND requests::text <> '[]'", [workspaceId]);
                        return [...nodes.rows.map((row) => row.value), ...requests.rows.map((row) => row.requests)];
                    },
                    { workspaceIds: [workspaceId] }
                )
        },
        releases: new PgReleasedBodies(db),
        errorLog: new PgUiErrorLog(workspace),
        appFolders: new PgAppFolderStore(workspace),
        // Every person's instance of a deleted app and the owner's test run, each namespace whole, at its head's epoch
        removeApp: async (appId) => {
            if (!isAppId(appId)) return;
            const heads = await db.transaction(
                async (tx) =>
                    (
                        await tx.query<{ address: string; epoch: string | number }>(
                            "SELECT address, epoch FROM namespace_head WHERE workspace_id = $1 AND address IN (split_part(address, '/', 1) || '/instance/' || $2, split_part(address, '/', 1) || '/instance/' || $2 || '.test') ORDER BY address",
                            [workspaceId, appId.toLowerCase()]
                        )
                    ).rows,
                { workspaceIds: [workspaceId] }
            );
            for (const head of heads) await namespaces.remove(head.address, Number(head.epoch));
        }
    };
}
