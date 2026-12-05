import { isReported, report } from '@punyts/core';
import type { Database, Queryable } from '@punyts/statenet-pg';
import { msSince, schemaLock } from '@punyts/statenet-pg';

/** The database as one workspace sees it: every transaction is set to that workspace for row-level security */
export interface WorkspaceDb {
    readonly workspaceId: string;
    transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
}

export function workspaceDb(db: Database, workspaceId: string): WorkspaceDb {
    const id = workspaceId.toLowerCase();
    return { workspaceId: id, transaction: (work) => db.transaction(work, { workspaceIds: [id] }) };
}

/** The category of the advisory locks' reports: which kind of key, and how long the wait was */
const LOCK_CATEGORY = 'stateui-pg.lock';

/** Holds the transaction-scoped advisory lock of a key, such as the files of one app, until the transaction ends */
export async function lockKey(tx: Queryable, key: string): Promise<void> {
    if (!isReported(LOCK_CATEGORY)) {
        await tx.query(`SELECT pg_advisory_xact_lock(${schemaLock('$1')})`, [key]);
        return;
    }
    const start = performance.now();
    await tx.query(`SELECT pg_advisory_xact_lock(${schemaLock('$1')})`, [key]);
    // The key's kind (`files`, `errors`), before the ids it holds
    report(LOCK_CATEGORY, 'Lock held', { lock: key.split(':')[0], ms: msSince(start) });
}

/** True when the workspace has an app part with this id */
export async function appExists(tx: Queryable, workspaceId: string, appId: string): Promise<boolean> {
    return (await tx.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM part WHERE workspace_id = $1 AND kind = 'apps' AND id = $2) AS found", [workspaceId, appId.toLowerCase()])).rows[0]?.found === true;
}

/**
 * A workspace's view of a transaction that is already open, for work that spans workspaces in one transaction (moving an
 * app between them): the caller set every workspace it touches in `app.workspace_ids`
 */
export function txWorkspaceDb(tx: Queryable, workspaceId: string): WorkspaceDb {
    return { workspaceId: workspaceId.toLowerCase(), transaction: (work) => work(tx) };
}
