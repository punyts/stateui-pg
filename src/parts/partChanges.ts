import pg from 'pg';
import { isReported, report } from '@punyts/core';
import { listenInSchema, schemaChannel } from '@punyts/statenet-pg';
import type { Database, Queryable } from '@punyts/statenet-pg';

/** The channel parts' changes are announced on (`pg_notify`), to every server in the database schema (`schemaChannel`) */
export const PART_CHANNEL = 'stateui_part';

/** The category of the listener's reports: listening, a notice taken, the connection lost and listening again */
const CHANGES_CATEGORY = 'stateui-pg.changes';

/** A change of a part another server made: which workspace, which part (by kind and name, the old name of a rename too) */
export interface PartNotice {
    readonly workspaceId: string;
    /** The part kind (`models`, `apps`, …) */
    readonly kind: string;
    readonly name: string;
}

/** The payload of a notice: short keys, well under the 8000 bytes a notification may carry */
export const partNotice = (source: string, workspaceId: string, kind: string, name: string): string => JSON.stringify({ s: source, w: workspaceId, k: kind, n: name });

/** Announces a change of a part to the other servers on the database, in the transaction that made it, as `source` */
export async function announcePart(tx: Queryable, source: string, workspaceId: string, kind: string, name: string): Promise<void> {
    await tx.query(`SELECT pg_notify(${schemaChannel('$1')}, $2)`, [PART_CHANNEL, partNotice(source, workspaceId, kind, name)]);
}

export interface PartChangesOptions {
    /** The wait before listening again after the connection dropped; 1 second by default */
    readonly retryMs?: number;
    /** Changes may have been missed while the connection was down: called once it is back */
    readonly onResync?: () => void;
    readonly report?: (message: string) => void;
}

export interface PartChanges {
    close(): Promise<void>;
}

/**
 * Listens for the changes of parts other servers announce (`WorkspaceSavesOptions.announceAs`), skipping this
 * server's own (`source`), on a connection of its own. A dropped connection is opened again; since notices sent
 * meanwhile are lost, `onResync` is called once it is back
 */
export async function listenToPartChanges(db: Database, source: string, listener: (notice: PartNotice) => void, options: PartChangesOptions = {}): Promise<PartChanges> {
    let client: pg.Client | undefined;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The channel of the database schema, named once listening */
    let channel = PART_CHANNEL;

    const onNotification = (message: pg.Notification): void => {
        if (message.channel !== channel || message.payload === undefined) return;
        try {
            const notice = JSON.parse(message.payload) as { s?: unknown; w?: unknown; k?: unknown; n?: unknown };
            if (notice.s === source || typeof notice.w !== 'string' || typeof notice.k !== 'string' || typeof notice.n !== 'string') return;
            if (isReported(CHANGES_CATEGORY)) report(CHANGES_CATEGORY, 'Part change heard', { workspaceId: notice.w, kind: notice.k, name: notice.n });
            listener({ workspaceId: notice.w, kind: notice.k, name: notice.n });
        } catch {
            // not a notice of ours
        }
    };

    const connect = async (again: boolean): Promise<void> => {
        const made = new pg.Client(db.pool.options);
        made.on('notification', onNotification);
        made.on('error', () => dropped(made));
        made.on('end', () => dropped(made));
        await made.connect();
        channel = await listenInSchema(made, PART_CHANNEL);
        if (closed) {
            await made.end().catch(() => undefined);
            return;
        }
        client = made;
        report(CHANGES_CATEGORY, again ? 'Listening to part changes again' : 'Listening to part changes', { channel });
        if (again) options.onResync?.();
    };

    const dropped = (which: pg.Client): void => {
        if (client !== which || closed) return;
        client = undefined;
        options.report?.('The listener of part changes lost its connection; listening again');
        report(CHANGES_CATEGORY, 'Part changes connection lost', { retryMs: options.retryMs ?? 1000 });
        const retry = (): void => {
            timer = undefined;
            if (closed) return;
            connect(true).catch(() => {
                report(CHANGES_CATEGORY, 'Part changes not listening yet: retrying', { retryMs: options.retryMs ?? 1000 });
                timer = setTimeout(retry, options.retryMs ?? 1000);
                (timer as { unref?: () => void }).unref?.();
            });
        };
        timer = setTimeout(retry, options.retryMs ?? 1000);
        (timer as { unref?: () => void }).unref?.();
    };

    await connect(false);
    return {
        close: async () => {
            closed = true;
            report(CHANGES_CATEGORY, 'Stopped listening to part changes', {});
            if (timer !== undefined) clearTimeout(timer);
            const current = client;
            client = undefined;
            await current?.end().catch(() => undefined);
        }
    };
}
