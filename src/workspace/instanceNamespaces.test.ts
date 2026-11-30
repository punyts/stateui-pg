import { FencedError } from '@punyts/state-sync/authority';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { createTestDatabase } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { STATEUI_PG_MIGRATIONS } from '../migrations.js';
import { pgWorkspaceStorage } from './PgWorkspaceStorage.js';

const WORKSPACE = 'e0000000-0000-4000-8000-000000000005';

let test: TestDatabase;

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

describe('instances as stored namespaces on state_node', () => {
    it("should keep a person's diff, their own unbound data and their person records apart, each at the person's address", async () => {
        // Arrange
        const repository = pgWorkspaceStorage(test.db, WORKSPACE).instances('u1');
        const app = '10000000-0000-4000-8000-000000000007';

        // Act
        await repository.writeData(app, 'notes', { model: 'note', records: { b: { text: 'two' }, a: { text: 'one' } } } as never);
        await repository.write(app, { app: {}, screens: {}, data: {} } as never, { app: {}, screens: { home: { x: 1 } }, data: { draft: 'hi' } } as never);

        // Assert
        expect((await repository.get(app)).value).toEqual({ screens: { home: { x: 1 } }, data: { draft: 'hi' } });
        expect(JSON.stringify((await repository.getData(app, 'notes')).value)).toBe(JSON.stringify({ model: 'note', records: { b: { text: 'two' }, a: { text: 'one' } } }));
        const addresses = (await test.db.query<{ address: string }>('SELECT DISTINCT address FROM state_node WHERE address LIKE $1', [`%/apps/${app}`])).rows.map((row) => row.address);
        expect(addresses).toEqual([`u1/apps/${app}`]);
    });

    it('should refuse a save under an older epoch than the instance was last saved under, and take a newer one', async () => {
        // Arrange
        const repository = pgWorkspaceStorage(test.db, WORKSPACE).instances('u2');
        const app = '10000000-0000-4000-8000-000000000008';
        const empty = { app: {}, screens: {}, data: {} } as never;
        await repository.write(app, empty, { app: {}, screens: { home: { x: 1 } }, data: {} } as never, { epoch: 2 });

        // Act
        const older = repository.write(app, empty, { app: {}, screens: { home: { x: 99 } }, data: {} } as never, { epoch: 1 });
        const olderData = repository.writeData(app, 'notes', { model: 'note', records: { a: { text: 'late' } } } as never, { epoch: 1 });
        await expect(older).rejects.toBeInstanceOf(FencedError);
        await expect(olderData).rejects.toBeInstanceOf(FencedError);
        await repository.write(app, empty, { app: {}, screens: { home: { x: 3 } }, data: {} } as never, { epoch: 3 });

        // Assert
        expect((await repository.get(app)).value).toEqual({ screens: { home: { x: 3 } } });
        const head = (await test.db.query<{ epoch: string }>('SELECT epoch FROM namespace_head WHERE address = $1', [`u2/apps/${app}`])).rows[0];
        expect(Number(head?.epoch)).toBe(3);
    });
});
