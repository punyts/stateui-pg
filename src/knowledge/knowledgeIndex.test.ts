import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '@punyts/statenet-pg';
import { createTestDatabase } from '@punyts/statenet-pg/testing';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { STATEUI_PG_MIGRATIONS } from '../migrations.js';
import { hashEmbedder } from '../embeddings/Embedder.js';
import type { Embedder } from '../embeddings/Embedder.js';
import { KnowledgeIndex, knowledgeHash, knowledgeTool } from './KnowledgeIndex.js';
import type { KnowledgeChunk, KnowledgeCorpus } from './KnowledgeIndex.js';

const CHUNKS: KnowledgeChunk[] = [
    { id: 'catalog/b_dental', kind: 'business', source: 'catalog.json', title: 'Dental practice', text: 'Business. Health care · NAICS 621210. Apps: patient chart, claims billing, appointments.' },
    { id: 'catalog/m_movement', kind: 'model', source: 'catalog.json', title: 'movement', text: 'Model business.inventory.movement. Stock moved between locations.' },
    { id: 'research/apps/kanban/1', kind: 'research', source: 'apps.md', title: 'Apps › projects and tasks', text: 'Teams track tasks on a board, dragging cards between lanes.' },
    { id: 'guide/logic', kind: 'guide', source: 'guide', title: 'Guide topic logic', text: 'Behavior goes in the logic of an app: machines and rules.' }
];

let test: TestDatabase;

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS, STATEUI_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

/** The hash embedder of 32 dimensions (a model the other tests do not use), counting the passages it embeds */
function counted(): { embedder: Embedder; texts: () => number } {
    const inner = hashEmbedder(32);
    let texts = 0;
    return {
        embedder: { ...inner, embed: (input, purpose) => ((texts += purpose === 'document' ? input.length : 0), inner.embed(input, purpose)) },
        texts: () => texts
    };
}

const encode = (vector: readonly number[]): string => Buffer.from(new Float32Array(vector).buffer).toString('base64');

describe('KnowledgeIndex', () => {
    it('should find a passage by its meaning and by a name the words match', async () => {
        // Arrange
        const index = new KnowledgeIndex(test.db, hashEmbedder(64), { chunks: CHUNKS, vectors: [] });

        // Act
        const byWords = await index.search({ query: 'drag cards between lanes' });
        const byName = await index.search({ query: 'business.inventory.movement' });

        // Assert
        expect(byWords[0]?.id).toBe('research/apps/kanban/1');
        expect(byName[0]?.id).toBe('catalog/m_movement');
        expect(byName[0]?.score).toBeGreaterThan(0);
    });

    it('should narrow a search to the kinds given and cap it at the limit', async () => {
        // Arrange
        const index = new KnowledgeIndex(test.db, hashEmbedder(64), { chunks: CHUNKS, vectors: [] });

        // Act
        const hits = await index.search({ query: 'logic rules machines app', kinds: ['guide', 'business'], limit: 1 });

        // Assert
        expect(hits.map((hit) => hit.id)).toEqual(['guide/logic']);
    });

    it('should use the shipped vectors, load a version once for every server, and remove the older version', async () => {
        // Arrange
        const inner = hashEmbedder(32);
        const shipped = await inner.embed(CHUNKS.slice(0, 3).map((chunk) => `${chunk.title}\n${chunk.text}`), 'document');
        const corpus: KnowledgeCorpus = {
            chunks: CHUNKS,
            vectors: [{ model: inner.model, dimensions: 32, vectors: Object.fromEntries(CHUNKS.slice(0, 3).map((chunk, at) => [knowledgeHash(chunk), encode(shipped[at] ?? [])])) }]
        };
        const first = counted();
        const second = counted();
        const changed = counted();

        // Act
        await new KnowledgeIndex(test.db, first.embedder, corpus).ensure();
        await new KnowledgeIndex(test.db, second.embedder, corpus).ensure();
        const newer = new KnowledgeIndex(test.db, changed.embedder, { chunks: CHUNKS.slice(1), vectors: [] });
        await newer.ensure();

        // Assert
        expect(first.texts()).toBe(1);
        expect(second.texts()).toBe(0);
        const versions = await test.db.query<{ corpus_version: string }>('SELECT DISTINCT corpus_version FROM knowledge_chunk WHERE model = $1', [inner.model]);
        expect(versions.rows.map((row) => row.corpus_version)).toEqual([newer.version]);
    });

    it('should answer the tool with the hits and refuse a kind it does not know', async () => {
        // Arrange
        const tool = knowledgeTool(new KnowledgeIndex(test.db, hashEmbedder(64), { chunks: CHUNKS, vectors: [] }));

        // Act
        const found = await tool.run({ query: 'dental practice claims' });
        const refused = await tool.run({ query: 'dental', kinds: ['secrets'] });

        // Assert
        expect(found.isError).toBe(false);
        expect((found.body as { results: { id: string }[] }).results[0]?.id).toBe('catalog/b_dental');
        expect(refused.isError).toBe(true);
    });

    it('should read an archetype\'s kinds by default, and every kind for any', async () => {
        // Arrange
        const tool = knowledgeTool(new KnowledgeIndex(test.db, hashEmbedder(64), { chunks: CHUNKS, vectors: [] }));
        const kindsOf = (body: unknown): string[] => (body as { results: { kind: string }[] }).results.map((result) => result.kind);

        // Act
        const game = await tool.run({ query: 'dental practice claims logic', archetype: 'game2d' });
        const any = await tool.run({ query: 'dental practice claims logic', archetype: 'any' });
        const unknown = await tool.run({ query: 'dental', archetype: 'poster' });

        // Assert
        expect(new Set(kindsOf(game.body))).toEqual(new Set(['guide']));
        expect(kindsOf(any.body)).toContain('business');
        expect(unknown.isError).toBe(true);
    });
});
