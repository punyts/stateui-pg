import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { testRecord } from '@punyts/statenet-pg/testing';
import { createTestDatabase } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { STATEUI_PG_MIGRATIONS } from '../migrations.js';
import { listenToPartChanges } from './partChanges.js';
import type { PartNotice } from './partChanges.js';
import { workspaceSaves } from './partReadModel.js';
import type { WorkspaceSavesOptions } from './partReadModel.js';

const WORKSPACE = 'c0000000-0000-4000-8000-00000000000c';
const CREATED = '2026-11-29T10:00:00.000Z';
let test: TestDatabase;
let ids = 0;

/** The parts' namespaces of a server, saved with the read model */
const server = (options: WorkspaceSavesOptions = {}): ReturnType<typeof testRecord> => testRecord(test.db, () => WORKSPACE, workspaceSaves(options));

/** A part's namespace: its state (`@part` and the body, or nothing once it is gone) at a revision */
const save = (storage: ReturnType<typeof testRecord>, address: string, state: Record<string, unknown>, revision: number): Promise<void> =>
    storage.save(address, { state: state as never, revision, log: [], applied: [] }, 1);

const header = (kind: string, id: string): Record<string, unknown> => ({ '@part': { id, kind, createdAt: CREATED } });
const newId = (): string => `d0000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

const rows = async (): Promise<Array<{ kind: string; name: string; revision: number; body: unknown }>> =>
    test.db.transaction(async (tx) => (await tx.query<{ kind: string; name: string; revision: number; body: unknown }>('SELECT kind, name, revision, body FROM part ORDER BY kind, name')).rows, { workspaceIds: [WORKSPACE] });

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

describe('the part read model', () => {
    it('should keep a row per part with its name, revision and definition through a create, write, rename and delete', async () => {
        // Arrange
        const storage = server();
        const [order, orders] = [newId(), newId()];

        // Act
        await save(storage, 'w/model/order', { ...header('models', order), fields: { total: { type: 'number' } } }, 1);
        await save(storage, 'w/data/orders', { ...header('data', orders), model: 'order', data: { records: { o1: { total: 3 } } } }, 1);
        await save(storage, 'w/model/order', { ...header('models', order), fields: { total: { type: 'number' }, paid: { type: 'boolean' } } }, 2);
        const written = await rows();
        await save(storage, 'w/model/purchase', { ...header('models', order), fields: { total: { type: 'number' } } }, 1);
        await save(storage, 'w/model/order', {}, 3);
        const renamed = await rows();
        await save(storage, 'w/model/purchase', {}, 2);
        await save(storage, 'w/system/parts', { [orders]: { kind: 'data', name: 'orders' } }, 1);
        const deleted = await rows();

        // Assert
        expect(written).toEqual([
            { kind: 'data', name: 'orders', revision: 1, body: { model: 'order' } },
            { kind: 'models', name: 'order', revision: 2, body: { fields: { total: { type: 'number' }, paid: { type: 'boolean' } } } }
        ]);
        expect(renamed.map((row) => `${row.kind}/${row.name}@${row.revision}`)).toEqual(['data/orders@1', 'models/purchase@1']);
        expect(deleted.map((row) => `${row.kind}/${row.name}`)).toEqual(['data/orders']);
    });

    it("should keep who made a part's newest change, an agent's or a person's, and keep it through a save without changes", async () => {
        // Arrange
        const storage = server();
        const id = newId();
        const change = (revision: number, actor?: string) => ({ id: `c${revision}`, path: '$.fields', op: 'set' as const, value: {}, base: revision - 1, revision, ...(actor !== undefined && { actor }) });
        const updatedBy = async (): Promise<string | null | undefined> =>
            test.db.transaction(async (tx) => (await tx.query<{ updated_by: string | null }>('SELECT updated_by FROM part WHERE id = $1', [id])).rows[0]?.updated_by, { workspaceIds: [WORKSPACE] });
        const state = { ...header('models', id), fields: {} };

        // Act
        await storage.save('w/model/actors', { state: state as never, revision: 1, log: [change(1, '1000000007')], applied: [] }, 1);
        const byPerson = await updatedBy();
        await storage.save('w/model/actors', { state: state as never, revision: 3, log: [change(2, '1000000007'), change(3, 'agent-1')], applied: [] }, 1);
        const byAgent = await updatedBy();
        await storage.save('w/model/actors', { state: state as never, revision: 3, log: [], applied: [] }, 2);
        const kept = await updatedBy();

        // Assert
        expect(byPerson).toBe('1000000007');
        expect(byAgent).toBe('agent-1');
        expect(kept).toBe('agent-1');
    });
});

describe('part changes across servers', () => {
    it('should tell a server of every part change another server makes (the old name of a rename too), and not of its own', async () => {
        // Arrange: two servers on one database
        const one = server({ announceAs: 'server-1' });
        const two = server({ announceAs: 'server-2' });
        const heardByOne: PartNotice[] = [];
        const listening = await listenToPartChanges(test.db, 'server-1', (notice) => heardByOne.push(notice));
        const [note, own] = [newId(), newId()];

        // Act
        await save(two, 'w/model/note', { ...header('models', note), fields: {} }, 1);
        await save(two, 'w/model/note', { ...header('models', note), fields: { done: { type: 'boolean' } } }, 2);
        await save(two, 'w/model/task', { ...header('models', note), fields: { done: { type: 'boolean' } } }, 1);
        await save(two, 'w/model/note', {}, 3);
        await save(one, 'w/model/own', { ...header('models', own), fields: {} }, 1);
        await save(two, 'w/model/task', {}, 2);

        // Assert
        await vi.waitFor(() => expect(heardByOne.map((notice) => notice.name)).toEqual(['note', 'note', 'task', 'note', 'task']));
        expect(heardByOne.every((notice) => notice.workspaceId === WORKSPACE && notice.kind === 'models')).toBe(true);
        await listening.close();
    });

    it('should announce nothing for a server that does not name itself', async () => {
        // Arrange
        const quiet = server();
        const heard: PartNotice[] = [];
        const listening = await listenToPartChanges(test.db, 'listener', (notice) => heard.push(notice));

        // Act
        await save(quiet, 'w/model/silent', { ...header('models', newId()), fields: {} }, 1);
        await new Promise((resolve) => setTimeout(resolve, 200));

        // Assert
        expect(heard).toEqual([]);
        await listening.close();
    });
});
