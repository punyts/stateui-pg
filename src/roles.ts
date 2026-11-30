import { heldRole } from '@punyts/statenet-pg';
import type { Database } from '@punyts/statenet-pg';

/**
 * Lets `role`, an aggregate's, do the workspace part of a save beside `grantAggregateRole` of @punyts/statenet-pg:
 * keep the `part` read model (`workspaceSaves`), announce its changes, and queue embedding jobs for the parts and
 * records a save changes. Nothing else. Safe to run again
 */
export async function grantAggregateEmbeddings(db: Database, role: string): Promise<void> {
    const schema = await heldRole(db, role);
    await db.transaction(async (tx) => {
        await tx.query(`GRANT SELECT, INSERT ON ${schema}.embedding_job TO ${role}`);
        await tx.query(`GRANT USAGE ON SEQUENCE ${schema}.embedding_job_id_seq TO ${role}`);
        await tx.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.part TO ${role}`);
    });
}
