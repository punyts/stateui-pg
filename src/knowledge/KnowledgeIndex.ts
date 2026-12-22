import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from '@punyts/statenet-pg';
import { ARCHETYPE_GUIDES } from '@punyts/statenet/stateui';
import type { UiToolDefinition } from '@punyts/statenet/stateui';
import type { Embedder } from '../embeddings/Embedder.js';
import type { KnownEmbeddingsFile } from '../embeddings/knownEmbeddings.js';

/** One passage of a knowledge corpus: a section of research, a catalog entry or a guide topic */
export interface KnowledgeChunk {
    /** Unique in the corpus, such as `research/businesses/restaurant-full-service/2` or `catalog/b_dentalPractice` */
    readonly id: string;
    /** What it is: research, design, industry, vertical, business, app, screen, component, model or guide */
    readonly kind: string;
    /** Where it comes from: a research file, `catalog.json` or `guide` */
    readonly source: string;
    readonly title: string;
    readonly text: string;
}

/** The passages of a corpus and the vectors shipped for them, keyed by `knowledgeHash` */
export interface KnowledgeCorpus {
    readonly chunks: readonly KnowledgeChunk[];
    readonly vectors: readonly KnownEmbeddingsFile[];
}

export interface KnowledgeHit {
    readonly id: string;
    readonly kind: string;
    readonly source: string;
    readonly title: string;
    readonly text: string;
    /** Cosine similarity of the passage to the query, 1 for the same direction */
    readonly score: number;
}

export interface KnowledgeSearch {
    readonly query: string;
    /** Only passages of these kinds */
    readonly kinds?: readonly string[];
    /** At most this many, 8 by default, at most 25 */
    readonly limit?: number;
}

/** The text a passage is embedded as: its title, then its text */
export const knowledgeText = (chunk: Pick<KnowledgeChunk, 'title' | 'text'>): string => `${chunk.title}\n${chunk.text}`;

/** The key of a passage's vector in a shipped file: the sha256 of its embedded text, base64url, as `known_embedding` */
export const knowledgeHash = (chunk: Pick<KnowledgeChunk, 'title' | 'text'>): string => createHash('sha256').update(knowledgeText(chunk)).digest('base64url');

/** How far down each ranking reciprocal rank fusion looks, and its constant */
const DEPTH = 60;
const FUSION = 60;

const literal = (vector: readonly number[]): string => `[${vector.join(',')}]`;

function decode(text: string, dimensions: number): number[] | undefined {
    const bytes = Buffer.from(text, 'base64');
    if (bytes.length !== dimensions * 4) return undefined;
    return Array.from({ length: dimensions }, (_, index) => bytes.readFloatLE(index * 4));
}

/**
 * Reads a corpus from a folder: `chunks.json` (an array of passages) and every file in `vectors/` (the shipped
 * vectors, one `KnownEmbeddingsFile` each). Answers `undefined` when the folder has no `chunks.json`
 */
export async function readKnowledgeCorpus(dir: string): Promise<KnowledgeCorpus | undefined> {
    const text = await readFile(join(dir, 'chunks.json'), 'utf8').catch(() => undefined);
    if (text === undefined) return undefined;
    const chunks = JSON.parse(text) as KnowledgeChunk[];
    const files = (await readdir(join(dir, 'vectors')).catch(() => [] as string[])).filter((name) => name.endsWith('.json')).sort();
    const vectors = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(dir, 'vectors', name), 'utf8')) as KnownEmbeddingsFile));
    return { chunks, vectors };
}

/**
 * A product's knowledge corpus in `knowledge_chunk`, searched by meaning and by words. `ensure` loads a corpus version
 * once for every server on the database: the vectors shipped for the embedder's model where a passage has one, the
 * embedder's for the rest, then removes the model's older versions. A search embeds the query, takes the nearest
 * passages by cosine distance and the best by full text, and merges the two rankings by reciprocal rank, because the
 * model knows meaning but not names such as `business.inventory.movement` or a NAICS code
 */
export class KnowledgeIndex {
    private loaded: Promise<void> | undefined;
    readonly version: string;

    constructor(
        private readonly db: Database,
        private readonly embedder: Embedder,
        private readonly corpus: KnowledgeCorpus,
        private readonly options: {
            readonly batch?: number;
            /**
             * Runs the load alone across the servers of the database (an advisory lock), so servers starting together
             * load the corpus once: the others find it stored
             */
            readonly exclusive?: (work: () => Promise<void>) => Promise<void>;
        } = {}
    ) {
        const hash = createHash('sha256');
        for (const chunk of corpus.chunks) hash.update(`\u0000${chunk.id}\u0000${chunk.kind}\u0000${chunk.source}\u0000${knowledgeText(chunk)}`);
        this.version = hash.digest('base64url').slice(0, 22);
    }

    /** The number of passages in the corpus */
    get size(): number {
        return this.corpus.chunks.length;
    }

    /** Loads the corpus's version when it is not complete in the database; again after a failure */
    ensure(): Promise<void> {
        const { exclusive } = this.options;
        this.loaded ??= (exclusive === undefined ? this.load() : exclusive(() => this.load())).catch((error: unknown) => {
            this.loaded = undefined;
            throw error;
        });
        return this.loaded;
    }

    private async load(): Promise<void> {
        const { model, dimensions } = this.embedder;
        const stored = new Set(
            (await this.db.query<{ id: string }>('SELECT id FROM knowledge_chunk WHERE corpus_version = $1 AND model = $2', [this.version, model])).rows.map((row) => row.id)
        );
        const missing = this.corpus.chunks.filter((chunk) => !stored.has(chunk.id));
        if (missing.length > 0) {
            const shipped = new Map<string, string>();
            for (const file of this.corpus.vectors) {
                if (file.model !== model || file.dimensions !== dimensions) continue;
                for (const [hash, vector] of Object.entries(file.vectors)) shipped.set(hash, vector);
            }
            const batch = this.options.batch ?? 500;
            for (let start = 0; start < missing.length; start += batch) {
                const slice = missing.slice(start, start + batch);
                const vectors = slice.map((chunk) => {
                    const known = shipped.get(knowledgeHash(chunk));
                    return known === undefined ? undefined : decode(known, dimensions);
                });
                const unknown = slice.flatMap((chunk, index) => (vectors[index] === undefined ? [index] : []));
                for (let at = 0; at < unknown.length; at += 32) {
                    const indexes = unknown.slice(at, at + 32);
                    const made = await this.embedder.embed(
                        indexes.map((index) => knowledgeText(slice[index] as KnowledgeChunk)),
                        'document'
                    );
                    indexes.forEach((index, position) => (vectors[index] = made[position]));
                }
                const rows = slice.map((chunk, index) => {
                    const vector = vectors[index];
                    if (vector === undefined || vector.length !== dimensions) throw new Error(`The embedder gave no ${dimensions}-dimension vector for knowledge ${chunk.id}`);
                    return { chunk, vector: literal(vector) };
                });
                await this.db.query(
                    `INSERT INTO knowledge_chunk (corpus_version, model, id, kind, source, title, body, embedding)
                     SELECT $1, $2, id, kind, source, title, body, embedding::vector
                       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) AS chunk(id, kind, source, title, body, embedding)
                     ON CONFLICT DO NOTHING`,
                    [
                        this.version,
                        model,
                        rows.map((row) => row.chunk.id),
                        rows.map((row) => row.chunk.kind),
                        rows.map((row) => row.chunk.source),
                        rows.map((row) => row.chunk.title),
                        rows.map((row) => row.chunk.text),
                        rows.map((row) => row.vector)
                    ]
                );
            }
        }
        await this.db.query('DELETE FROM knowledge_chunk WHERE model = $1 AND corpus_version <> $2', [model, this.version]);
    }

    async search(search: KnowledgeSearch): Promise<KnowledgeHit[]> {
        const query = search.query.trim().slice(0, 2000);
        if (query === '') return [];
        await this.ensure();
        const [vector] = await this.embedder.embed([query], 'query');
        if (vector === undefined) return [];
        const dims = this.embedder.dimensions;
        const limit = Math.min(Math.max(Math.trunc(search.limit ?? 8), 1), 25);
        const kinds = search.kinds !== undefined && search.kinds.length > 0 ? [...search.kinds] : null;
        const rows = (
            await this.db.query<{ id: string; kind: string; source: string; title: string; body: string; score: number }>(
                `WITH chunk AS (
                     SELECT * FROM knowledge_chunk WHERE corpus_version = $1 AND model = $2 AND ($3::text[] IS NULL OR kind = ANY($3::text[]))
                 ),
                 words AS (
                     SELECT to_tsquery('english', coalesce(string_agg(quote_literal(lexeme), ' | '), '')) AS query
                       FROM unnest(tsvector_to_array(to_tsvector('english', $4))) AS lexeme
                 ),
                 near AS (
                     SELECT id, row_number() OVER (ORDER BY (embedding::vector(${dims})) <=> ($5::vector(${dims})), id) AS rank
                       FROM chunk ORDER BY (embedding::vector(${dims})) <=> ($5::vector(${dims})), id LIMIT ${DEPTH}
                 ),
                  worded AS (
                     SELECT id, row_number() OVER (ORDER BY ts_rank_cd(search, words.query) DESC, id) AS rank
                       FROM chunk, words WHERE search @@ words.query
                      ORDER BY ts_rank_cd(search, words.query) DESC, id LIMIT ${DEPTH}
                 ),
                 fused AS (
                     SELECT id, sum(1.0 / (${FUSION} + rank)) AS fusion FROM (SELECT * FROM near UNION ALL SELECT * FROM worded) AS ranked GROUP BY id
                 )
                 SELECT chunk.id, chunk.kind, chunk.source, chunk.title, chunk.body,
                        1 - ((chunk.embedding::vector(${dims})) <=> ($5::vector(${dims}))) AS score
                   FROM fused JOIN chunk ON chunk.id = fused.id
                  ORDER BY fused.fusion DESC, chunk.id
                  LIMIT $6`,
                [this.version, this.embedder.model, kinds, query, literal(vector), limit]
            )
        ).rows;
        return rows.map((row) => ({ id: row.id, kind: row.kind, source: row.source, title: row.title, text: row.body, score: Math.round(Number(row.score) * 1000) / 1000 }));
    }
}

/** The kinds of passage a search may narrow to */
export const KNOWLEDGE_KINDS: readonly string[] = Object.freeze(['research', 'design', 'industry', 'vertical', 'business', 'app', 'screen', 'component', 'model', 'guide']);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The archetypes `knowledge_search` takes */
const ARCHETYPE_NAMES: readonly string[] = Object.keys(ARCHETYPE_GUIDES);

/** The kinds an archetype reads by default; undefined for every kind (no archetype, any, or an app) */
function archetypeKinds(archetype: unknown): string[] | undefined {
    if (typeof archetype !== 'string' || !Object.hasOwn(ARCHETYPE_GUIDES, archetype)) return undefined;
    const kinds = ARCHETYPE_GUIDES[archetype as keyof typeof ARCHETYPE_GUIDES].knowledge;
    return kinds === undefined ? undefined : [...kinds];
}

/** The agent's `knowledge_search`: the product's research, catalog and guide, by meaning and by words */
export function knowledgeTool(index: KnowledgeIndex): UiToolDefinition {
    return {
        name: 'knowledge_search',
        description:
            "Search Magnetic's knowledge. Research on how businesses run and the software they use (apps, screens, flows, compliance, data standards, localization); design practice (colour, typography, layout and spacing, the design of each kind of screen, forms, interface writing, charts and tables, accessibility, interaction and feedback, and the visual style that suits each industry and audience); the catalog of industries, businesses, apps, screens, components and models; and the guide topics on building apps. Search before you plan an app for a business or need, and before you choose a theme or design a screen. { query } in plain words or names (\"dental practice scheduling\", \"colours for a law firm\", \"design of an empty list\", \"business.inventory.movement\", \"NAICS 7225\") answers the closest passages, best first, each with its id, kind, source, title, text and a score from 0 to 1. Narrow with kinds: design for design practice, research for the business research, a catalog kind for its entries, guide for the topics. archetype, the archetype of the app you build, reads its kinds by default (a deck design and guide, a game guide; an app every kind); kinds or archetype any widen it. The catalog names library parts as they are in the library: take them with ui_parts_search (library: true).",
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'What to find, in plain words or names' },
                kinds: { type: 'array', items: { type: 'string', enum: [...KNOWLEDGE_KINDS] }, description: 'Only passages of these kinds' },
                archetype: { type: 'string', enum: [...ARCHETYPE_NAMES, 'any'], description: 'The archetype of the app you build: its kinds unless kinds is given; any reads every kind' },
                limit: { type: 'number', description: 'At most this many, 8 by default, at most 25' }
            },
            required: ['query']
        } as never,
        annotations: READ_ONLY,
        run: async (args) => {
            const { query, kinds, limit, archetype } = args as Record<string, unknown>;
            if (typeof query !== 'string' || query.trim() === '') return { isError: true, body: { error: 'invalid-argument', message: 'knowledge_search needs "query": what to find, in plain words' } };
            if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some((kind) => typeof kind !== 'string' || !KNOWLEDGE_KINDS.includes(kind)))) {
                return { isError: true, body: { error: 'invalid-argument', message: `"kinds" lists some of: ${KNOWLEDGE_KINDS.join(', ')}` } };
            }
            if (archetype !== undefined && archetype !== 'any' && !ARCHETYPE_NAMES.includes(archetype as string)) {
                return { isError: true, body: { error: 'invalid-argument', message: `"archetype" is one of: ${ARCHETYPE_NAMES.join(', ')}, any` } };
            }
            const read = kinds !== undefined ? (kinds as string[]) : archetypeKinds(archetype);
            if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit))) return { isError: true, body: { error: 'invalid-argument', message: '"limit" is a number' } };
            const results = await index.search({ query, ...(read !== undefined && { kinds: read }), ...(typeof limit === 'number' && { limit }) });
            return { isError: false, body: { results } };
        }
    };
}
