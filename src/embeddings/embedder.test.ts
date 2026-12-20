import { localEmbedder } from './Embedder.js';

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
});
