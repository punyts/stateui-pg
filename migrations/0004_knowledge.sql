-- The passages of a product's knowledge corpus (docs/design/magnetic-knowledge.md): its research, catalog and guide,
-- the same for every workspace, so no row-level security. A corpus is loaded once per version (the hash of its
-- passages) and model; an older version is removed when a newer one is complete. A search is hybrid: the vectors by
-- cosine distance and `search` by full text. The table holds a few tens of thousands of rows, so the vectors have no
-- index.

CREATE TABLE knowledge_chunk (
    corpus_version text NOT NULL,
    model text NOT NULL,
    id text NOT NULL,
    kind text NOT NULL,
    source text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    embedding vector NOT NULL,
    search tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED,
    PRIMARY KEY (corpus_version, model, id),
    CHECK (vector_dims(embedding) > 0)
);
CREATE INDEX knowledge_chunk_search ON knowledge_chunk USING gin (search);
