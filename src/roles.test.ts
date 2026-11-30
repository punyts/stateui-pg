import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantAggregateRole, STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { createTestDatabase } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { STATEUI_PG_MIGRATIONS } from './migrations.js';
import { grantAggregateEmbeddings } from './roles.js';

const WORKSPACE = 'a0000000-0000-4000-8000-000000000001';
const ROLE = 'punyts_aggregate_embeddings_test';
let test: TestDatabase;

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
    await test.db.query(`DO $$ BEGIN CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
});

afterAll(async () => {
    await test.db.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${test.schema} FROM ${ROLE}; REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${test.schema} FROM ${ROLE}; REVOKE ALL ON SCHEMA ${test.schema} FROM ${ROLE}`);
    await test.drop();
});

/** Runs one statement as the role, in the workspace; answers the error's message, or 'ok' */
const as = (sql: string): Promise<string> =>
    test.db
        .transaction(
            async (tx) => {
                await tx.query(`SET LOCAL ROLE ${ROLE}`);
                await tx.query(sql);
                return 'ok';
            },
            { workspaceIds: [WORKSPACE] }
        )
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));

describe('the aggregate role', () => {
    it('should let the aggregate queue embeddings and keep the part rows beside its state grants, and change nothing else', async () => {
        // Arrange
        await grantAggregateRole(test.db, ROLE);
        await grantAggregateEmbeddings(test.db, ROLE);

        // Act
        const outcomes = [
            await as(`INSERT INTO embedding_job (workspace_id, source_kind, source_id) VALUES ('${WORKSPACE}', 'person-record', '1/instance/x/b/k')`),
            await as('SELECT * FROM part'),
            await as(`INSERT INTO part (workspace_id, kind, id, name, revision, body, created_at, updated_at) VALUES ('${WORKSPACE}', 'apps', 'b0000000-0000-4000-8000-000000000002', 'a2', 1, '{}', now(), now())`),
            await as('DELETE FROM embedding')
        ];

        // Assert
        expect(outcomes.map((outcome) => (outcome === 'ok' ? 'ok' : /permission denied/.test(outcome) ? 'denied' : outcome))).toEqual(['ok', 'ok', 'ok', 'denied']);
    });
});
