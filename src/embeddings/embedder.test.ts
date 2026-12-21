import { embeddingRuns, localEmbedder } from './Embedder.js';

const pipeline = vi.fn();

vi.mock('@huggingface/transformers', () => ({ pipeline: (...args: unknown[]) => pipeline(...args), env: {} }));

describe('localEmbedder', () => {
    it('should load the model with no CPU memory arena and no memory pattern', async () => {
        // Arrange
        pipeline.mockResolvedValue(async (texts: string[]) => ({ tolist: () => texts.map(() => [1]) }));
        const embedder = localEmbedder();

        // Act
        const vectors = await embedder.embed(['a shape'], 'document');

        // Assert
        expect(vectors).toEqual([[1]]);
        expect(pipeline).toHaveBeenCalledWith('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
            dtype: 'fp32',
            session_options: { enableCpuMemArena: false, enableMemPattern: false }
        });
    });

    it('should embed long texts a few at a time and keep the order', async () => {
        // Arrange
        const runs: number[] = [];
        pipeline.mockResolvedValue(async (texts: string[]) => {
            runs.push(texts.length);
            return { tolist: () => texts.map((text) => [text.length]) };
        });
        const texts = [...Array.from({ length: 20 }, (_, at) => 'x'.repeat(3000 + at)), 'short'];

        // Act
        const vectors = await localEmbedder().embed(texts, 'document');

        // Assert
        expect(runs).toEqual([8, 8, 5]);
        expect(vectors).toEqual(texts.map((text) => [text.length]));
    });
});

describe('embeddingRuns', () => {
    it('should keep 32 short texts in one run', () => {
        // Arrange
        const texts = Array.from({ length: 32 }, () => 'a field label');

        // Act
        const runs = embeddingRuns(texts);

        // Assert
        expect(runs).toEqual([texts]);
    });
});
