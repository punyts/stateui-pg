import type { NamespaceReader, Queryable } from '@punyts/statenet-pg';
import { enqueueEmbedding } from './EmbeddingIndex.js';
import type { EmbeddingSource } from './EmbeddingIndex.js';

/** A record field of a dataset: `<owner>/data/<dataset>/<record key>`, its namespace's address and the key, one vector per embedded field, everyone's */
export const RECORD_SOURCE = 'record';
/** A record field of a person binding: `<user state address>/<binding>/<record key>`, one vector per embedded field, the person's own */
export const PERSON_RECORD_SOURCE = 'person-record';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Records = Readonly<Record<string, Json>>;

const isObject = (value: unknown): value is Record<string, Json> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The fields of a model body that say `embed: true` and hold strings, sorted */
export function embeddedFields(model: unknown): string[] {
    if (!isObject(model) || !isObject(model['fields'])) return [];
    return Object.entries(model['fields'])
        .filter(([, declaration]) => isObject(declaration) && declaration['embed'] === true && declaration['type'] === 'string')
        .map(([name]) => name)
        .sort();
}

/** The records of a dataset's namespace state (`data.records`), `{}` when it has none */
const recordsIn = (state: Readonly<Record<string, unknown>>): Records => (isObject(state['data']) && isObject(state['data']['records']) ? state['data']['records'] : {});
/** The address of a dataset's namespace: `<owner>/data/<dataset>` */
const DATASET_ADDRESS = /^[^/]+\/data\/([^/]+)$/;
/**
 * The state of an owner's test run, `<owner>/instance/<appId>.test` (docs/design/stateui-test-runs.md): its copies of
 * datasets are thrown away by a reset and never embedded
 */
const TEST_RUN_ADDRESS = /^[^/]+\/instance\/[^/]+\.test$/;
/** The address of a person's state of an app: `<person>/instance/<appId>` */
const INSTANCE_ADDRESS = /^[^/]+\/instance\/[^/]+$/;
const modelOf = (body: unknown): string | undefined => (isObject(body) && typeof body['model'] === 'string' ? body['model'] : undefined);
const fieldOf = (record: Json | undefined, field: string): Json | undefined => (isObject(record) ? record[field] : undefined);

/** The `[key, field]`s whose value differs between two record maps, for the fields given: added, changed and removed records */
export function changedRecordFields(before: Records, after: Records, fields: readonly string[]): Array<readonly [string, string]> {
    const changed: Array<readonly [string, string]> = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        for (const field of fields) {
            if (JSON.stringify(fieldOf(before[key], field)) !== JSON.stringify(fieldOf(after[key], field))) changed.push([key, field]);
        }
    }
    return changed;
}

/** The model a dataset of a workspace names, by the dataset's name */
async function datasetModel(tx: Queryable, workspaceId: string, name: string): Promise<string | undefined> {
    return modelOf((await tx.query<{ body: unknown }>("SELECT body FROM part WHERE workspace_id = $1 AND kind = 'data' AND name = $2", [workspaceId, name])).rows[0]?.body);
}

async function modelBody(tx: Queryable, workspaceId: string, name: string | undefined): Promise<unknown> {
    if (name === undefined) return undefined;
    return (await tx.query<{ body: unknown }>("SELECT body FROM part WHERE workspace_id = $1 AND kind = 'models' AND name = $2", [workspaceId, name])).rows[0]?.body;
}

/** The state of a namespace as the record holds it, `{}` when it has none */
async function stateOf(record: NamespaceReader, address: string): Promise<Readonly<Record<string, unknown>>> {
    const state = (await record.load(address))?.state;
    return isObject(state) ? state : {};
}

/** The addresses of a workspace's namespaces the index lists that match a pattern (all workspaces the connection sees without one) */
async function indexedAddresses(db: Queryable, pattern: RegExp, workspaceId?: string): Promise<Array<{ readonly address: string; readonly workspaceId: string }>> {
    const rows = (await db.query<{ address: string; workspace_id: string }>(workspaceId === undefined ? 'SELECT address, workspace_id FROM namespace_head' : 'SELECT address, workspace_id FROM namespace_head WHERE workspace_id = $1', workspaceId === undefined ? [] : [workspaceId])).rows;
    return rows.filter((row) => pattern.test(row.address)).map((row) => ({ address: row.address, workspaceId: row.workspace_id }));
}

/** The person bindings of a person's state: each binding's model and records */
function bindingsOf(state: Readonly<Record<string, unknown>>): Array<{ readonly binding: string; readonly model: string; readonly records: Records }> {
    const data = isObject(state['data']) ? state['data'] : {};
    const models = isObject(state['models']) ? state['models'] : {};
    return Object.entries(data).flatMap(([binding, records]) => {
        const model = models[binding];
        return typeof model === 'string' && isObject(records) ? [{ binding, model, records }] : [];
    });
}

/**
 * Queues the record fields a part change touches, in its transaction: every record of a dataset that moved to another
 * model, and for a model whose embedded fields changed, those fields of every record of its datasets and person
 * bindings, read from the record (the namespaces the index lists). A record edit is a save of the dataset's
 * namespace, queued by `queueNamespaceRecordChanges`
 */
export async function queueRecordChanges(tx: Queryable, record: NamespaceReader, change: { readonly workspaceId: string; readonly kind: string; readonly id: string; readonly before?: unknown; readonly after?: unknown }): Promise<void> {
    const { workspaceId } = change;
    const queue = (sourceKind: string, sourceId: string, field: string): Promise<void> => enqueueEmbedding(tx, { workspaceId, sourceKind, sourceId, field });
    /** Queues the fields of every record of the workspace's datasets of these names */
    const queueDatasets = async (names: ReadonlySet<string>, fields: readonly string[]): Promise<void> => {
        if (names.size === 0 || fields.length === 0) return;
        for (const { address } of await indexedAddresses(tx, DATASET_ADDRESS, workspaceId)) {
            if (!names.has(DATASET_ADDRESS.exec(address)?.[1] ?? '')) continue;
            for (const key of Object.keys(recordsIn(await stateOf(record, address)))) for (const field of fields) await queue(RECORD_SOURCE, `${address}/${key}`, field);
        }
    };
    if (change.kind === 'data') {
        const [from, to] = [modelOf(change.before), modelOf(change.after)];
        if (from === to || change.after === undefined) return;
        // Another model: every field either model embeds, of every record in the dataset's namespace
        const fields = [...new Set([...embeddedFields(await modelBody(tx, workspaceId, from)), ...embeddedFields(await modelBody(tx, workspaceId, to))])];
        const names = (await tx.query<{ name: string }>("SELECT name FROM part WHERE workspace_id = $1 AND kind = 'data' AND id = $2", [workspaceId, change.id])).rows.map((row) => row.name);
        await queueDatasets(new Set(names), fields);
        return;
    }
    if (change.kind !== 'models') return;
    const before = new Set(embeddedFields(change.before));
    const after = new Set(embeddedFields(change.after));
    const fields = [...new Set([...before, ...after])].filter((field) => before.has(field) !== after.has(field));
    if (fields.length === 0) return;
    const modelNames = new Set((await tx.query<{ name: string }>("SELECT name FROM part WHERE workspace_id = $1 AND kind = 'models' AND id = $2", [workspaceId, change.id])).rows.map((row) => row.name));
    if (modelNames.size === 0) return;
    const datasets = (await tx.query<{ name: string }>("SELECT name FROM part WHERE workspace_id = $1 AND kind = 'data' AND body->>'model' = ANY($2::text[])", [workspaceId, [...modelNames]])).rows.map((row) => row.name);
    await queueDatasets(new Set(datasets), fields);
    // The records of every person binding of the model, in every person's state
    for (const { address } of await indexedAddresses(tx, INSTANCE_ADDRESS, workspaceId)) {
        if (TEST_RUN_ADDRESS.test(address)) continue;
        for (const { binding, model, records } of bindingsOf(await stateOf(record, address))) {
            if (!modelNames.has(model)) continue;
            for (const key of Object.keys(records)) for (const field of fields) await queue(PERSON_RECORD_SOURCE, `${address}/${binding}/${key}`, field);
        }
    }
}

/**
 * Queues the record fields that a save of a namespace changes, in its transaction (the record index's read models): for a dataset's namespace, the fields its model embeds of the records that
 * differ; for a person's state, the same for each person binding, before or after
 */
export const queueNamespaceRecordChanges = {
    read: ['data', 'models'] as const,
    run: async (tx: Queryable, save: { readonly workspaceId: string; readonly address: string; readonly before: Readonly<Record<string, unknown>>; readonly after: Readonly<Record<string, unknown>> }): Promise<void> => {
        const dataset = DATASET_ADDRESS.exec(save.address)?.[1];
        if (dataset !== undefined) {
            const fields = embeddedFields(await modelBody(tx, save.workspaceId, await datasetModel(tx, save.workspaceId, dataset)));
            for (const [key, field] of changedRecordFields(recordsIn(save.before), recordsIn(save.after), fields)) {
                await enqueueEmbedding(tx, { workspaceId: save.workspaceId, sourceKind: RECORD_SOURCE, sourceId: `${save.address}/${key}`, field });
            }
            return;
        }
        if (TEST_RUN_ADDRESS.test(save.address) || !INSTANCE_ADDRESS.test(save.address)) return;
        const was = { data: isObject(save.before['data']) ? save.before['data'] : {}, models: isObject(save.before['models']) ? save.before['models'] : {} };
        const now = { data: isObject(save.after['data']) ? save.after['data'] : {}, models: isObject(save.after['models']) ? save.after['models'] : {} };
        for (const binding of new Set([...Object.keys(was.data), ...Object.keys(now.data)])) {
            const before = isObject(was.data[binding]) ? was.data[binding] : {};
            const after = isObject(now.data[binding]) ? now.data[binding] : {};
            const models = [...new Set([was.models[binding], now.models[binding]].filter((model): model is string => typeof model === 'string'))];
            const fields = new Set<string>();
            for (const model of models) for (const field of embeddedFields(await modelBody(tx, save.workspaceId, model))) fields.add(field);
            // another model: every embedded field of every record either side holds, as for a dataset
            const pairs = models.length > 1 ? [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => [...fields].map((field) => [key, field] as const)) : changedRecordFields(before, after, [...fields]);
            for (const [key, field] of pairs) await enqueueEmbedding(tx, { workspaceId: save.workspaceId, sourceKind: PERSON_RECORD_SOURCE, sourceId: `${save.address}/${binding}/${key}`, field });
        }
    }
};

/** Splits a source id into its first `count - 1` segments and the rest, which is a record key and may hold `/` */
function segments(sourceId: string, count: number): string[] | undefined {
    const parts = sourceId.split('/');
    if (parts.length < count) return undefined;
    return [...parts.slice(0, count - 1), parts.slice(count - 1).join('/')];
}

/** What the embedding worker reads record fields with: the text of a dataset record's or a person record's field, from the record */
export function recordSources(record: NamespaceReader): { readonly [RECORD_SOURCE]: EmbeddingSource; readonly [PERSON_RECORD_SOURCE]: EmbeddingSource } {
    return {
        /** The text of a dataset record's field while its model still embeds the field */
        [RECORD_SOURCE]: async (tx, job) => {
            // `<owner>/data/<dataset>`, the dataset's namespace, then the record's key
            const [owner, branch, dataset, key] = segments(job.sourceId, 4) ?? [];
            if (owner === undefined || branch !== 'data' || dataset === undefined || key === undefined) return undefined;
            if (!embeddedFields(await modelBody(tx, job.workspaceId, await datasetModel(tx, job.workspaceId, dataset))).includes(job.field)) return undefined;
            const value = fieldOf(recordsIn(await stateOf(record, `${owner}/data/${dataset}`))[key], job.field);
            return typeof value === 'string' ? { text: value } : undefined;
        },
        /** The text of a person record's field while its model still embeds the field, as the person's own */
        [PERSON_RECORD_SOURCE]: async (tx, job) => {
            // `<person>/instance/<appId>`, the person's state of the app, then the binding and the record's key
            const [owner, branch, appId, binding, key] = segments(job.sourceId, 5) ?? [];
            if (owner === undefined || appId === undefined || branch !== 'instance' || binding === undefined || key === undefined) return undefined;
            const found = bindingsOf(await stateOf(record, `${owner}/${branch}/${appId}`)).find((entry) => entry.binding === binding);
            if (found === undefined || !embeddedFields(await modelBody(tx, job.workspaceId, found.model)).includes(job.field)) return undefined;
            const value = fieldOf(found.records[key], job.field);
            return typeof value === 'string' ? { text: value, owner } : undefined;
        }
    };
}

/**
 * Queues every embedded field of every record, in datasets and person bindings, of every workspace the connection
 * sees, reading the namespaces the index lists from the record: for `reindex`, run as the database's owner, which
 * sees past row-level security
 */
export async function queueAllRecords(db: Queryable, record: NamespaceReader): Promise<void> {
    const fieldsOf = new Map<string, Promise<string[]>>();
    const embedded = (workspaceId: string, model: string | undefined): Promise<string[]> => {
        const key = `${workspaceId}/${model ?? ''}`;
        let fields = fieldsOf.get(key);
        if (fields === undefined) fieldsOf.set(key, (fields = modelBody(db, workspaceId, model).then(embeddedFields)));
        return fields;
    };
    for (const { address, workspaceId } of await indexedAddresses(db, DATASET_ADDRESS)) {
        const fields = await embedded(workspaceId, await datasetModel(db, workspaceId, DATASET_ADDRESS.exec(address)?.[1] ?? ''));
        for (const key of Object.keys(recordsIn(await stateOf(record, address)))) for (const field of fields) await enqueueEmbedding(db, { workspaceId, sourceKind: RECORD_SOURCE, sourceId: `${address}/${key}`, field });
    }
    for (const { address, workspaceId } of await indexedAddresses(db, INSTANCE_ADDRESS)) {
        if (TEST_RUN_ADDRESS.test(address)) continue;
        for (const { binding, model, records } of bindingsOf(await stateOf(record, address))) {
            const fields = await embedded(workspaceId, model);
            for (const key of Object.keys(records)) for (const field of fields) await enqueueEmbedding(db, { workspaceId, sourceKind: PERSON_RECORD_SOURCE, sourceId: `${address}/${binding}/${key}`, field });
        }
    }
}
