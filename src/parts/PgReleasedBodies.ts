import { keepRecordJson, readRecordJson } from '@punyts/statenet-pg';
import type { Database, ObjectStore } from '@punyts/statenet-pg';
import type { PartKind, ReleasedBodies, ReleasedBody, ReleasedEntry, ReleasedFilter, ReleasedRef } from '@punyts/statenet/stateui';

interface EntryRow {
    readonly kind: PartKind;
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly hash: string;
    readonly base: string | null;
}

interface BodyRow extends EntryRow {
    /** The newest version's; null for an older one, whose body is in the record */
    readonly body: ReleasedBody['body'] | null;
}

/** Where the record keeps a released body */
export const releaseKey = (owner: string, kind: string, id: string, version: string): string => `${owner}/releases/${kind}/${id}/${version}.json`;

function entryOf(row: EntryRow): ReleasedEntry {
    return { kind: row.kind, id: row.id, name: row.name, version: row.version, hash: row.hash, ...(row.base !== null && { base: row.base }) };
}

/**
 * The released bodies of every owner (docs/design/statenet-library.md, "Released bodies"): each version's body in the
 * record (`releaseKey`), and a `part_release` row listing it, which keeps the body of the newest version of each part
 * for search (docs/design/statenet-persistence.md). Each call runs in a transaction that sees the one owner it names,
 * which is the workspace of its rows; a version kept once is never replaced. The bodies are `json`, so their key order
 * holds
 */
export class PgReleasedBodies implements ReleasedBodies {
    constructor(
        private readonly db: Database,
        private readonly objects: ObjectStore
    ) {}

    async keep(owner: string, bodies: readonly ReleasedBody[]): Promise<void> {
        if (bodies.length === 0) return;
        // in the record before a row lists it
        for (const body of bodies) await keepRecordJson(this.objects, releaseKey(owner, body.kind, body.id, body.version), body.body);
        await this.db.transaction(
            async (tx) => {
                for (const body of bodies) {
                    await tx.query(
                        'INSERT INTO part_release (workspace_id, kind, id, version, name, hash, base, body) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (workspace_id, kind, id, version) DO NOTHING',
                        [owner, body.kind, body.id, body.version, body.name, body.hash, body.base ?? null, JSON.stringify(body.body)]
                    );
                    // only the newest version of the part keeps its body here
                    await tx.query(
                        `UPDATE part_release SET body = NULL WHERE workspace_id = $1 AND kind = $2 AND id = $3 AND body IS NOT NULL
                           AND version <> (SELECT version FROM part_release WHERE workspace_id = $1 AND kind = $2 AND id = $3 ORDER BY released_at DESC, version DESC LIMIT 1)`,
                        [owner, body.kind, body.id]
                    );
                }
            },
            { workspaceIds: [owner] }
        );
    }

    async entries(owner: string, filter: ReleasedFilter = {}): Promise<readonly ReleasedEntry[]> {
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<EntryRow>(
                        `SELECT kind, id, name, version, hash, base FROM part_release
                         WHERE workspace_id = $1 AND ($2::text[] IS NULL OR kind = ANY ($2)) AND ($3::uuid IS NULL OR id = $3) AND ($4::text IS NULL OR name = $4)
                         ORDER BY kind, id, released_at`,
                        [owner, filter.kinds ?? null, filter.id ?? null, filter.name ?? null]
                    )
                ).rows,
            { workspaceIds: [owner] }
        );
        return rows.map(entryOf);
    }

    async bodies(owner: string, refs: readonly ReleasedRef[]): Promise<readonly ReleasedBody[]> {
        if (refs.length === 0) return [];
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<BodyRow>(
                        `SELECT r.kind, r.id, r.name, r.version, r.hash, r.base, r.body FROM part_release r
                         JOIN unnest($2::text[], $3::uuid[], $4::text[]) AS wanted (kind, id, version) ON r.kind = wanted.kind AND r.id = wanted.id AND r.version = wanted.version
                         WHERE r.workspace_id = $1`,
                        [owner, refs.map((ref) => ref.kind), refs.map((ref) => ref.id), refs.map((ref) => ref.version)]
                    )
                ).rows,
            { workspaceIds: [owner] }
        );
        return Promise.all(
            rows.map(async (row) => {
                const body = row.body ?? (await readRecordJson<ReleasedBody['body']>(this.objects, releaseKey(owner, row.kind, row.id, row.version)));
                if (body === undefined) throw new Error(`The record has no body of ${row.kind} ${row.id}@${row.version}: run statenet-server state move`);
                return { ...entryOf(row), body };
            })
        );
    }
}
