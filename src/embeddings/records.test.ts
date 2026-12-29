import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { datasetStateAddress, NamespaceUiInstanceRepository, testPersonOf, userStateAddress } from '@punyts/statenet/stateui';
import type { UiInstanceRepository, UiPartBodies } from '@punyts/statenet/stateui';
import { createStatenetParts } from '@punyts/statenet/stateui';
import type { StatenetParts } from '@punyts/statenet/stateui';
import { STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { STATEUI_PG_MIGRATIONS } from '../migrations.js';
import { createTestDatabase, testRecord } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { workspaceSaves } from '../parts/partReadModel.js';
import { hashEmbedder } from './Embedder.js';
import { EmbeddingIndex } from './EmbeddingIndex.js';
import { changedRecordFields, embeddedFields, PERSON_RECORD_SOURCE, queueAllRecords, RECORD_SOURCE, recordSources } from './records.js';
import { RecordSimilarity } from './RecordSimilarity.js';

const WORKSPACE = 'c0000000-0000-4000-8000-000000000003';
const APP = 'd0000000-0000-4000-8000-000000000004';
/** The tickets dataset's namespace */
const TICKETS_ADDRESS = datasetStateAddress(WORKSPACE, 'tickets');

const TICKET_MODEL = { fields: { title: { type: 'string', embed: true }, notes: { type: 'string', embed: true }, status: { type: 'string' } } } as unknown as UiPartBodies['models'];
const TICKET_RECORDS = {
    t1: { title: 'Printer jams on every page', notes: 'paper stuck in the tray', status: 'open' },
    t2: { title: 'Password reset email never arrives', notes: 'login account email', status: 'open' },
    t3: { title: 'Laptop battery drains overnight', notes: 'power battery charge', status: 'closed' }
};
const APP_BODY = { uses: { data: { tickets: { dataset: 'tickets' }, mine: { model: 'ticket', scope: 'person' } } }, start: 'home', screens: { home: { root: { component: 'panel' } } } } as unknown as UiPartBodies['apps'];

let test: TestDatabase;
let storage: StatenetParts;
let namespaces: ReturnType<typeof testRecord>;
let index: EmbeddingIndex;
let similarity: RecordSimilarity;

const jobs = async (): Promise<Array<{ source_kind: string; source_id: string; field: string }>> =>
    (await test.db.query<{ source_kind: string; source_id: string; field: string }>('SELECT source_kind, source_id, field FROM embedding_job ORDER BY source_id, field')).rows;
const place = (person: string) => ({ workspaceId: WORKSPACE, parts: storage.parts, appId: APP, person });
/** A person's instances of the workspace's apps, in the same namespaces */
const instances = (person: string): UiInstanceRepository => new NamespaceUiInstanceRepository(namespaces, (appId) => userStateAddress(person, appId));

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
    // a part change reads the records it queues from the record it is saved to
    const record = { load: (address: string) => namespaces.load(address) };
    namespaces = testRecord(test.db, () => WORKSPACE, workspaceSaves({ embedRecords: true, record }));
    storage = createStatenetParts({ ownerId: WORKSPACE, storage: namespaces });
    index = new EmbeddingIndex(test.db, hashEmbedder(256), recordSources(namespaces));
    similarity = new RecordSimilarity(index);
    await storage.parts.create({ kind: 'models', name: 'ticket', body: TICKET_MODEL });
    await storage.parts.create({ kind: 'data', name: 'tickets', body: { model: 'ticket', records: TICKET_RECORDS } as unknown as UiPartBodies['data'] });
    await storage.parts.create({ kind: 'apps', name: 'helpdesk', id: APP, body: APP_BODY });
});

afterAll(async () => {
    await storage.close();
    await index.stop();
    await test.drop();
});

describe('embeddedFields and changedRecordFields', () => {
    it('should take only string fields that say embed: true', () => {
        expect(embeddedFields({ fields: { a: { type: 'string', embed: true }, b: { type: 'number', embed: true }, c: { type: 'string' } } })).toEqual(['a']);
    });

    it('should name each added, changed and removed record field', () => {
        expect(changedRecordFields({ a: { x: '1', y: '1' }, b: { x: '1' } }, { a: { x: '2', y: '1' }, c: { x: '3' } }, ['x', 'y'])).toEqual([
            ['a', 'x'],
            ['b', 'x'],
            ['c', 'x']
        ]);
    });
});

describe('Record embeddings and similar', () => {
    it('should answer similar over a dataset with the keys of the closest records', async () => {
        // Arrange
        await index.drain();

        // Act
        const answer = await similarity.similar(place('alice'), { binding: 'tickets', field: 'title', text: 'printer jams', limit: 2 });

        // Assert
        expect(answer.kind).toBe('found');
        if (answer.kind !== 'found') return;
        expect(answer.results).toHaveLength(2);
        expect(answer.results[0]?.key).toBe('t1');
        expect(answer.results[0]?.score).toBeGreaterThan(answer.results[1]?.score ?? 1);
    });

    it('should queue only the record and field an edit changes', async () => {
        // Arrange
        await index.drain();
        const stored = await storage.parts.findByName('data', 'tickets');
        const records = structuredClone((stored?.body as unknown as { records: Record<string, Record<string, string>> }).records);
        (records['t2'] as Record<string, string>)['notes'] = 'single sign on';
        (records['t3'] as Record<string, string>)['status'] = 'open';

        // Act
        await storage.parts.write('data', 'tickets', { model: 'ticket', records } as unknown as UiPartBodies['data'], stored?.revision ?? 0);

        // Assert
        expect(await jobs()).toEqual([{ source_kind: RECORD_SOURCE, source_id: `${TICKETS_ADDRESS}/t2`, field: 'notes' }]);
        await index.drain();
    });

    it("should search a person binding's records of that person only", async () => {
        // Arrange
        await instances('alice').writeData(APP, 'mine', { model: 'ticket', records: { a1: { title: 'Monitor flickers', notes: '', status: 'open' } } } as never);
        await instances('bob').writeData(APP, 'mine', { model: 'ticket', records: { b1: { title: 'Monitor flickers badly', notes: '', status: 'open' } } } as never);
        await index.drain();

        // Act
        const alice = await similarity.similar(place('alice'), { binding: 'mine', field: 'title', text: 'monitor flickers' });
        const bob = await similarity.similar(place('bob'), { binding: 'mine', field: 'title', text: 'monitor flickers' });

        // Assert
        expect(alice.kind === 'found' && alice.results.map((found) => found.key)).toEqual(['a1']);
        expect(bob.kind === 'found' && bob.results.map((found) => found.key)).toEqual(['b1']);
    });

    it("should queue nothing for a test run's copy of a dataset, on a save or when the model starts to embed a field", async () => {
        // Arrange
        await index.drain();

        // Act
        await instances(testPersonOf(WORKSPACE)).writeData(APP, 'tickets', { model: 'ticket', records: { t1: { title: 'Printer jams in a test run', notes: '', status: 'open' } } } as never);

        // Assert: the next test's requeue of the model leaves it out too
        expect(await jobs()).toEqual([]);
    });

    it('should refuse a field the model does not embed, and a binding the app does not have', async () => {
        expect(await similarity.similar(place('alice'), { binding: 'tickets', field: 'status', text: 'open' })).toEqual({
            kind: 'refused',
            reason: 'the field "status" of the model "ticket" is not a string field with embed: true'
        });
        expect((await similarity.similar(place('alice'), { binding: 'other', field: 'title', text: 'x' })).kind).toBe('refused');
    });

    it('should queue every record of the model when a field starts to be embedded, and forget it when it stops', async () => {
        // Arrange
        await index.drain();
        const model = await storage.parts.findByName('models', 'ticket');
        const embedded = { fields: { ...TICKET_MODEL.fields, status: { type: 'string', embed: true } } } as unknown as UiPartBodies['models'];

        // Act
        await storage.parts.write('models', 'ticket', embedded, model?.revision ?? 0);
        const queued = await jobs();
        await index.drain();
        const found = await similarity.similar(place('alice'), { binding: 'tickets', field: 'status', text: 'closed' });
        await storage.parts.write('models', 'ticket', TICKET_MODEL, (model?.revision ?? 0) + 1);
        await index.drain();
        const left = await test.db.query<{ count: number | string }>("SELECT count(*) AS count FROM embedding WHERE field = 'status'");

        // Assert
        expect(queued.filter((job) => job.field === 'status').map((job) => job.source_id.split('/').pop()).sort()).toEqual(['a1', 'b1', 't1', 't2', 't3']);
        expect(found.kind === 'found' && found.results.length).toBe(3);
        expect(Number(left.rows[0]?.count)).toBe(0);
    });

    it('should queue every embedded field of every record for a reindex', async () => {
        // Arrange
        await index.drain();

        // Act
        await queueAllRecords(test.db, namespaces);

        // Assert: three dataset records and two person records, two embedded fields each
        const queued = await jobs();
        expect(queued.filter((job) => job.source_kind === RECORD_SOURCE)).toHaveLength(6);
        expect(queued.filter((job) => job.source_kind === PERSON_RECORD_SOURCE)).toHaveLength(4);
        await index.drain();
    });
});
