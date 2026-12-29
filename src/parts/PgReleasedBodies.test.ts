import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { createTestDatabase, memoryObjectStore } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import type { ReleasedBody } from '@punyts/statenet/stateui';
import { STATEUI_PG_MIGRATIONS } from '../migrations.js';
import { PgReleasedBodies } from './PgReleasedBodies.js';

const OWNER = 'c0000000-0000-4000-8000-0000000000a1';
const OTHER = 'c0000000-0000-4000-8000-0000000000a2';
const PARTY = 'd0000000-0000-4000-8000-0000000000b1';
const STATE = 'd0000000-0000-4000-8000-0000000000b2';
let test: TestDatabase;

const released = (kind: ReleasedBody['kind'], id: string, name: string, version: string, body: Record<string, unknown>, base?: string): ReleasedBody =>
    ({ kind, id, name, version, hash: `sha256:${name}${version}`, ...(base !== undefined && { base }), body } as ReleasedBody);

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

describe('PgReleasedBodies', () => {
    it('should keep each version once with its key order, list the versions a filter takes and read the bodies named, per owner', async () => {
        // Arrange
        const store = new PgReleasedBodies(test.db, memoryObjectStore());
        await store.keep(OWNER, [
            released('models', PARTY, 'party', '1.0.0', { fields: { zeta: { type: 'string' }, alpha: { type: 'string' } } }),
            released('models', PARTY, 'party', '1.1.0+acme.1', { fields: { zeta: { type: 'string' } } }, 'library.model.common.party.person@1.1.0'),
            released('references', STATE, 'state', '1.0.0', { values: {} })
        ]);
        await store.keep(OWNER, [released('models', PARTY, 'party', '1.0.0', { replaced: true })]);

        // Act
        const models = await store.entries(OWNER, { kinds: ['models'], name: 'party' });
        const all = await store.entries(OWNER);
        const bodies = await store.bodies(OWNER, [
            { kind: 'models', id: PARTY, version: '1.0.0' },
            { kind: 'models', id: PARTY, version: '9.9.9' }
        ]);
        const other = await store.entries(OTHER);

        // Assert
        expect(models.map((entry) => [entry.version, entry.base])).toEqual([
            ['1.0.0', undefined],
            ['1.1.0+acme.1', 'library.model.common.party.person@1.1.0']
        ]);
        expect(all).toHaveLength(3);
        expect(bodies.map((body) => [body.version, Object.keys((body.body['fields'] as Record<string, unknown>) ?? {})])).toEqual([['1.0.0', ['zeta', 'alpha']]]);
        expect(other).toEqual([]);
        // the newest version keeps its body in the index; the older one is read from the record
        const kept = (await test.db.transaction((tx) => tx.query<{ version: string; kept: boolean }>("SELECT version, body IS NOT NULL AS kept FROM part_release WHERE workspace_id = $1 AND kind = 'models' ORDER BY version", [OWNER]), { workspaceIds: [OWNER] })).rows;
        expect(kept).toEqual([
            { version: '1.0.0', kept: false },
            { version: '1.1.0+acme.1', kept: true }
        ]);
    });
});
