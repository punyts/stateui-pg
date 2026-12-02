import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAggregate } from '@punyts/statenet';
import { createStatenetParts, testPersonOf } from '@punyts/statenet/stateui';
import type { ServicesStorage, StatenetParts, UiPartRepository } from '@punyts/statenet/stateui';
import { workspaceSaves } from '../../../index.js';
import { createDatabase, PgEpochStorage } from '@punyts/statenet-pg';
import type { Database } from '@punyts/statenet-pg';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { StateWriter } from '@punyts/statenet/node';
import { aggregateStorage, PgNamespaceWorkspaces } from '@punyts/statenet-pg';
import { edgeTestDatabase } from '../../testing/testDb.js';
import { pgWorkspaceStorage } from './workspaceStorage.js';

const ALICE = 'a0000000-0000-4000-8000-000000000001';
const BOB = 'b0000000-0000-4000-8000-000000000002';

let test: TestDatabase;
let alice: ServicesStorage;
let bob: ServicesStorage;
let aliceParts: StatenetParts;
let bobParts: StatenetParts;

/** A workspace's storage on a connection, its namespaces saved through an aggregate as a server saves them */
const storageOf = (db: Database, workspaceId: string): ServicesStorage =>
    pgWorkspaceStorage(db, workspaceId, { namespaces: new StateWriter(new PgNamespaceWorkspaces(db), createAggregate(aggregateStorage(db, workspaceSaves()))).forWorkspace(workspaceId) });

/** A workspace's parts in its namespaces, with the `part` read model */
const partsOf = (workspaceId: string): StatenetParts => createStatenetParts({ ownerId: workspaceId, storage: new PgEpochStorage(test.db, () => workspaceId, 1000, workspaceSaves()) });

beforeAll(async () => {
    test = await edgeTestDatabase();
    alice = storageOf(test.db, ALICE);
    bob = storageOf(test.db, BOB);
    aliceParts = partsOf(ALICE);
    bobParts = partsOf(BOB);
});

afterAll(async () => {
    await aliceParts.close();
    await bobParts.close();
    await test.drop();
});

async function appOf(parts: UiPartRepository, name: string): Promise<string> {
    const created = await parts.create({
        kind: 'apps',
        name,
        body: {
            home: 'home',
            screens: { home: { root: { component: 'column' } } }
        } as never
    });
    if (created.kind !== 'created') throw new Error(created.kind);
    return created.part.id;
}

async function* bytesOf(text: string): AsyncIterable<Uint8Array> {
    yield new TextEncoder().encode(text);
}

async function text(content: AsyncIterable<Uint8Array> | undefined): Promise<string | undefined> {
    if (content === undefined) return undefined;
    let read = '';
    for await (const chunk of content) read += new TextDecoder().decode(chunk);
    return read;
}

describe('instances', () => {
    it("should keep each person's diff over the definition, in key order, and drop it when it is empty", async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'counter');
        const own = alice.instances(ALICE);
        const bobsUse = alice.instances(BOB);
        const definition = { data: { count: 0, label: 'x' } };

        // Act
        const written = await own.write(app, definition, {
            data: { zeta: 1, count: 2, alpha: 3, label: 'x' }
        });
        const read = await own.get(app);
        const other = await bobsUse.get(app);
        await own.write(app, definition, definition);
        const emptied = await own.get(app);

        // Assert
        expect(written).toEqual({ data: { zeta: 1, count: 2, alpha: 3 } });
        expect(Object.keys((read.value['data'] ?? {}) as object)).toEqual(['zeta', 'count', 'alpha']);
        expect(other.value).toEqual({});
        expect(emptied.value).toEqual({});
    });

    it('should keep person records per binding and remove them with the instance on reset', async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'notes');
        const own = alice.instances(ALICE);
        await own.write(app, { route: { screen: 'home' } }, { route: { screen: 'edit' } });

        // Act
        await own.writeData(app, 'notes', {
            model: 'note',
            records: { b: { text: 'two' }, a: { text: 'one' } }
        });
        const before = await own.getData(app, 'notes');
        await own.reset(app);

        // Assert
        expect(Object.keys(before.value?.records ?? {})).toEqual(['b', 'a']);
        expect((await own.getData(app, 'notes')).value).toBeUndefined();
        expect((await own.get(app)).value).toEqual({});
    });

    it("should remove every person's instance of an app and the owner's test run with removeApp, and keep the other apps'", async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'shared');
        const other = await appOf(aliceParts.parts, 'kept');
        const definition = { route: { screen: 'home' } };
        const changed = { route: { screen: 'edit' } };
        await alice.instances(ALICE).write(app, definition, changed);
        await alice.instances(BOB).write(app, definition, changed);
        await alice.instances(BOB).write(other, definition, changed);
        const tester = alice.instances(testPersonOf(ALICE));
        await tester.write(app, definition, changed);

        // Act
        await alice.removeApp?.(app);

        // Assert
        expect((await tester.get(app)).value).toEqual({});
        expect((await alice.instances(ALICE).get(app)).value).toEqual({});
        expect((await alice.instances(BOB).get(app)).value).toEqual({});
        expect((await alice.instances(BOB).get(other)).value).toEqual(changed);
    });
});

describe('streams', () => {
    it("should keep the workspace's streams in Postgres and list every namespace for the collection", async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'gallery');
        await alice.instances(ALICE).write(app, {}, { data: { note: 'kept' } });

        // Act
        const stored = await alice.streams.store.put(ALICE, bytesOf('hello'), 100);
        const tooLarge = await alice.streams.store.put(ALICE, bytesOf('x'.repeat(200)), 100);
        const hash = stored.kind === 'stored' ? stored.hash : '';
        const range = await text(await alice.streams.store.open(ALICE, hash, { start: 1, end: 3 }));
        const states = await alice.streams.states();

        // Assert
        expect(stored).toMatchObject({ kind: 'stored', size: 5 });
        expect(tooLarge.kind).toBe('too-large');
        expect(range).toBe('ell');
        expect((await alice.streams.store.list(ALICE)).map((stream) => stream.hash)).toContain(hash);
        expect(JSON.stringify(states)).toContain('"note":"kept"');
    });

    it('should remove the preview errors of a deleted app', async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'shelf');
        await alice.errorLog.append(app, { code: 'X', message: 'broken', severity: 'error' } as never);

        // Act
        await alice.appFolders.remove(app);

        // Assert
        expect(await alice.errorLog.list(app)).toEqual([]);
    });
});

describe('PgUiErrorLog', () => {
    it('should keep the newest errors of a stored app, and only the latest load of a view when asked', async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'flaky');
        const error = (n: number): never => ({ code: `E${n}`, message: `error ${n}`, severity: 'error' }) as never;

        // Act
        const stored = await alice.errorLog.append(app, error(1), {
            viewId: 'v1',
            load: 1
        });
        await alice.errorLog.append(app, error(2), { viewId: 'v1', load: 2 });
        await alice.errorLog.append(app, error(3), { viewId: 'v2', load: 1 });
        const notAnApp = await alice.errorLog.append('c0000000-0000-4000-8000-000000000009', error(4));
        await alice.errorLog.keepFrom(app, { viewId: 'v1', load: 2 });

        // Assert
        expect(stored).toBe(true);
        expect(notAnApp).toBe(false);
        expect((await alice.errorLog.list(app)).map((logged) => logged.code)).toEqual(['E2']);
    });
});

describe('Isolation', () => {
    it("should never show one workspace another's parts, instances or streams", async () => {
        // Arrange
        const app = await appOf(aliceParts.parts, 'private');
        await alice.instances(ALICE).write(app, {}, { data: { secret: 1 } });
        const secret = await alice.streams.store.put(ALICE, bytesOf('secret'), 100);
        const hash = secret.kind === 'stored' ? secret.hash : '';

        // Act
        const seen = {
            byId: await bobParts.parts.findById('apps', app),
            byName: await bobParts.parts.findByName('apps', 'private'),
            list: (await bobParts.parts.list('apps')).map((part) => part.name),
            instance: (await bob.instances(BOB).get(app)).value,
            bytes: await bob.streams.store.open(ALICE, hash),
            streams: await bob.streams.store.list(ALICE)
        };
        const sameName = await bobParts.parts.create({
            kind: 'apps',
            name: 'private',
            body: { home: 'home', screens: {} } as never
        });

        // Assert
        expect(seen).toEqual({
            byId: undefined,
            byName: undefined,
            list: [],
            instance: {},
            bytes: undefined,
            streams: []
        });
        expect(sameName.kind).toBe('created');
    });

    it('should return no rows to a role without BYPASSRLS that has not set its workspace, or set another', async () => {
        // Arrange
        await appOf(aliceParts.parts, 'guarded');
        await test.db.query('DO $$ BEGIN CREATE ROLE punyts_rls_test NOLOGIN NOSUPERUSER NOBYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$');
        await test.db.query(`GRANT USAGE ON SCHEMA ${test.schema} TO punyts_rls_test`);
        await test.db.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA ${test.schema} TO punyts_rls_test`);

        // Act
        const count = (workspaceIds?: readonly string[]): Promise<number> =>
            test.db.transaction(
                async (tx) => {
                    await tx.query('SET LOCAL ROLE punyts_rls_test');
                    return (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM part')).rows[0]?.n ?? -1;
                },
                workspaceIds === undefined ? {} : { workspaceIds }
            );
        const none = await count();
        const others = await count([BOB]);
        const own = await count([ALICE]);
        const insertElsewhere = (): Promise<void> =>
            test.db.transaction(
                async (tx) => {
                    await tx.query('SET LOCAL ROLE punyts_rls_test');
                    await tx.query("INSERT INTO part (workspace_id, kind, id, name, revision, body, created_at, updated_at) VALUES ($1, 'apps', gen_random_uuid(), 'sneaky', 1, '{}', now(), now())", [
                        ALICE
                    ]);
                },
                { workspaceIds: [BOB] }
            );

        // Assert
        expect(none).toBe(0);
        expect(own).toBeGreaterThan(0);
        expect(others).toBe((await bobParts.parts.list('apps')).length);
        await expect(insertElsewhere()).rejects.toThrow(/row-level security/);
    });
});
