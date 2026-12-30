import type { NamespaceReader, NamespaceSave, Queryable } from '@punyts/statenet-pg';
import { enqueueEmbedding } from '../embeddings/EmbeddingIndex.js';
import { PART_SOURCE } from '../embeddings/partText.js';
import { queueNamespaceRecordChanges, queueRecordChanges } from '../embeddings/records.js';
import { announcePart } from './partChanges.js';

/** The reserved key of a part's namespace: its id, kind and when it was made */
const PART_KEY = '@part';

/** The kinds the `part` table holds */
const PART_KINDS: readonly string[] = ['apps', 'themes', 'logic', 'models', 'references', 'lenses', 'data', 'components', 'patterns', 'assets', 'bundles', 'prompts'];

interface Header {
    readonly id: string;
    readonly kind: string;
    readonly createdAt: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function headerOf(value: unknown): Header | undefined {
    if (!isObject(value) || typeof value['id'] !== 'string' || typeof value['kind'] !== 'string' || !PART_KINDS.includes(value['kind']) || typeof value['createdAt'] !== 'string') return undefined;
    return { id: value['id'], kind: value['kind'], createdAt: value['createdAt'] };
}

/** The definition of a part as the read model keeps it: its state without `@part`, and a dataset's without its records */
function definitionOf(kind: string, state: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const { [PART_KEY]: _header, ...body } = state;
    if (kind !== 'data') return body;
    const { data: _records, ...rest } = body;
    return rest;
}

export interface WorkspaceSavesOptions {
    /** Queues the embedding of every part a save changes, in its transaction */
    readonly embedParts?: boolean;
    /** Queues the embedding of every record field a model marks `embed: true` when it changes, in datasets and person state */
    readonly embedRecords?: boolean;
    /** Where a part change reads the records it queues (`embedRecords`): the record */
    readonly record?: NamespaceReader;
    /** Announces every change of a part to the other servers on the database, as this server (`listenToPartChanges`) */
    readonly announceAs?: string;
}

/**
 * Keeps the `part` table as a read model of the parts' namespaces (docs/design/statenet-patterns.md, "Where parts are
 * kept"), in the transaction of each save: a namespace whose state has `@part` is the row of that id with the name its
 * address ends in, its revision and its definition; one whose `@part` went (a delete, or the old name of a rename)
 * removes the row of that id while it still has that name. A row keeps who made its newest change (`updated_by`, from
 * `save.changes`). The parts themselves live in the namespaces; the rows are what SQL reads (search, access, the
 * embeddings)
 */
export async function savePartRow(tx: Queryable, save: NamespaceSave, options: WorkspaceSavesOptions = {}): Promise<void> {
    const header = headerOf(save.after[PART_KEY]);
    const was = headerOf(save.before[PART_KEY]);
    const name = save.address.slice(save.address.lastIndexOf('/') + 1);
    if (header === undefined) {
        if (was === undefined) return;
        const removed = (await tx.query<{ body: unknown }>('DELETE FROM part WHERE workspace_id = $1 AND kind = $2 AND id = $3 AND name = $4 RETURNING body', [save.workspaceId, was.kind, was.id, name])).rows[0];
        // the old name of a rename is announced too, though the row may already carry the new one
        if (options.announceAs !== undefined) await announcePart(tx, options.announceAs, save.workspaceId, was.kind, name);
        if (removed === undefined) return;
        if (options.embedParts === true) await enqueueEmbedding(tx, { workspaceId: save.workspaceId, sourceKind: PART_SOURCE, sourceId: `${was.kind}/${was.id}` });
        if (options.embedRecords === true && options.record !== undefined) await queueRecordChanges(tx, options.record, { workspaceId: save.workspaceId, kind: was.kind, id: was.id, before: removed.body });
        return;
    }
    const body = definitionOf(header.kind, save.after);
    const before = (await tx.query<{ body: unknown }>('SELECT body FROM part WHERE workspace_id = $1 AND kind = $2 AND id = $3', [save.workspaceId, header.kind, header.id])).rows[0]?.body;
    // who made the save's newest change; a save without changes (one sent again, a move) keeps who the row names
    const newest = save.changes[save.changes.length - 1];
    await tx.query(
        `INSERT INTO part (workspace_id, kind, id, name, revision, body, created_at, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)
         ON CONFLICT (workspace_id, kind, id) DO UPDATE SET name = EXCLUDED.name, revision = EXCLUDED.revision, body = EXCLUDED.body, updated_at = now(),
             updated_by = CASE WHEN $9 THEN EXCLUDED.updated_by ELSE part.updated_by END`,
        [save.workspaceId, header.kind, header.id, name, save.revision, JSON.stringify(body), header.createdAt, newest?.actor ?? null, newest !== undefined]
    );
    if (options.announceAs !== undefined) await announcePart(tx, options.announceAs, save.workspaceId, header.kind, name);
    if (options.embedParts === true) await enqueueEmbedding(tx, { workspaceId: save.workspaceId, sourceKind: PART_SOURCE, sourceId: `${header.kind}/${header.id}` });
    if (options.embedRecords === true && options.record !== undefined) await queueRecordChanges(tx, options.record, { workspaceId: save.workspaceId, kind: header.kind, id: header.id, ...(before !== undefined && { before }), after: body });
}

/**
 * What the record index (`PgRecordIndex`) runs in a workspace's transaction for every save: the `part` read model, and
 * with `embedRecords` the record fields the save changes
 */
export function workspaceSaves(options: WorkspaceSavesOptions = {}): { readonly read: readonly string[]; readonly run: (tx: Queryable, save: NamespaceSave) => Promise<void> } {
    return {
        read: [PART_KEY, ...queueNamespaceRecordChanges.read],
        run: async (tx, save) => {
            await savePartRow(tx, save, options);
            if (options.embedRecords === true) await queueNamespaceRecordChanges.run(tx, save);
        }
    };
}
