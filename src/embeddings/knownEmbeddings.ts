import type { Database } from '@punyts/statenet-pg';

/**
 * The vectors a seed ships for its texts (`<owner>.embeddings.json` beside the seed): one model's, keyed by the
 * sha256 of each text (base64url, as `embedding.source_hash`), each a little-endian float32 array in base64
 */
export interface KnownEmbeddingsFile {
    readonly model: string;
    readonly dimensions: number;
    readonly vectors: Readonly<Record<string, string>>;
}

const encode = (vector: readonly number[]): string => Buffer.from(new Float32Array(vector).buffer).toString('base64');

function decode(text: string, dimensions: number): number[] {
    const bytes = Buffer.from(text, 'base64');
    if (bytes.length !== dimensions * 4) throw new Error('A known embedding has the wrong size for its dimensions');
    const floats = new Float32Array(dimensions);
    for (let index = 0; index < dimensions; index++) floats[index] = bytes.readFloatLE(index * 4);
    return Array.from(floats);
}

/** Adds a file's vectors to `known_embedding`, keeping the ones already there; answers how many it read */
export async function loadKnownEmbeddings(db: Database, file: KnownEmbeddingsFile): Promise<number> {
    const entries = Object.entries(file.vectors);
    for (let start = 0; start < entries.length; start += 500) {
        const slice = entries.slice(start, start + 500);
        await db.query(
            `INSERT INTO known_embedding (model, source_hash, embedding)
             SELECT $1, hash, vector::vector FROM unnest($2::text[], $3::text[]) AS known(hash, vector)
             ON CONFLICT (model, source_hash) DO NOTHING`,
            [file.model, slice.map(([hash]) => hash), slice.map(([, vector]) => `[${decode(vector, file.dimensions).join(',')}]`)]
        );
    }
    return entries.length;
}

/** The vectors of one model stored for the sources of the workspaces given, as a seed's file */
export async function exportKnownEmbeddings(db: Database, model: string, dimensions: number, workspaceIds: readonly string[]): Promise<KnownEmbeddingsFile> {
    const rows = await db.transaction(
        async (tx) =>
            (
                await tx.query<{ source_hash: string; embedding: string }>(
                    'SELECT DISTINCT ON (source_hash) source_hash, embedding::text AS embedding FROM embedding WHERE model = $1 AND workspace_id = ANY($2::uuid[]) ORDER BY source_hash',
                    [model, workspaceIds]
                )
            ).rows,
        { workspaceIds }
    );
    const vectors: Record<string, string> = {};
    for (const row of rows) vectors[row.source_hash] = encode(JSON.parse(row.embedding) as number[]);
    return { model, dimensions, vectors };
}
