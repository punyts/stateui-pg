import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { createTestDatabase } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { partHash } from '@punyts/statenet/stateui';
import { STATEUI_PG_MIGRATIONS } from '../migrations.js';
// @ts-expect-error the migration is a plain module without types
import { renameProperties, up } from '../../migrations/0006_property_renames.mjs';

const WORKSPACE = 'c0000000-0000-4000-8000-0000000000a1';
const PART = 'd0000000-0000-4000-8000-0000000000b1';
let test: TestDatabase;

const node = (bordered: boolean) => ({ component: 'panel', bordered, children: { tabs: { component: 'tabs', appearance: 'pill', '<-justify': '$.x' } } });

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

describe('0006_property_renames', () => {
    it('should rename a node\'s properties in place and map their literal values', () => {
        // Arrange
        const before = { component: 'link', plain: true, href: '/x', suggested: { plain: false }, children: { list: { component: 'radioField', appearance: 'list' } } };

        // Act
        const after = renameProperties(before);

        // Assert
        expect(after).toEqual({ component: 'link', underline: 'hover', href: '/x', suggested: { underline: 'always' }, children: { list: { component: 'radioField', appearance: 'plain' } } });
        expect(Object.keys(after)).toEqual(['component', 'underline', 'href', 'suggested', 'children']);
        expect(renameProperties({ component: 'button', plain: true })).toEqual({ component: 'button', plain: true });
    });

    it('should rewrite the read model and the release, and restamp the hashes', async () => {
        // Arrange
        const content = { root: node(true) };
        const hash = partHash('components', content);
        const stamp = { version: '1.0.0', hash, revision: 1 };
        await test.db.query("INSERT INTO part (workspace_id, kind, id, name, revision, body, created_at, updated_at) VALUES ($1, 'components', $2, 'timer', 1, $3, now(), now())", [WORKSPACE, PART, JSON.stringify({ ...content, '@version': stamp })]);
        await test.db.query("INSERT INTO part_release (workspace_id, kind, id, version, name, hash, body) VALUES ($1, 'components', $2, '1.0.0', 'timer', $3, $4)", [WORKSPACE, PART, hash, JSON.stringify(content)]);
        const client = await test.db.pool.connect();

        // Act
        try {
            await client.query('BEGIN');
            await up(client);
            await client.query('COMMIT');
        } finally {
            client.release();
        }

        // Assert
        const renamed = { component: 'panel', variant: 'outline', children: { tabs: { component: 'tabs', indicator: 'pill', '<-justify': '$.x' } } };
        const newHash = partHash('components', { root: renamed });
        expect((await test.db.query('SELECT body FROM part WHERE id = $1', [PART])).rows[0]?.body).toEqual({ root: renamed, '@version': { ...stamp, hash: newHash } });
        expect((await test.db.query('SELECT hash, body FROM part_release WHERE id = $1', [PART])).rows[0]).toEqual({ hash: newHash, body: { root: renamed } });
    });
});
