# Search

The SDK has four search entry points. All of them run through the governed read path, so purpose,
ACL and cell masking apply as they do to a SQL query.

| Entry point | Route | Use it for |
|---|---|---|
| `relata.search({ query, type, ... })` | `POST /v1/search` | Full-text (BM25) search with highlights, facets and filters |
| `relata.namespace(type).query({...})` / `SearchClient.query({ from, ... })` | `POST /v1/search` (typed JSON body) | A typed retrieval door: text, filters, `rankBy` |
| `VectorClient.hybridSearch`, `similarTo`, `knnSearch` | `POST /v1/query` | BM25 + vector fusion, multi-vector similarity, pure KNN |
| `relata.query("HYBRID_SEARCH FROM ...")` | `POST /v1/query` | The same operators in SQL, with the result's `embedding` flag |

See [Search and retrieval](https://relatadb.dev/docs/reference/search) for ranking, typo
tolerance and index behaviour.

## The lexical fallback

Vector similarity needs an embedder. **Without `RELATA_EMBED_URL` on the server, vector
similarity, hybrid search and memory recall fall back to token overlap**, and results carry
`embedding.mode = "lexical-fallback"` (`embedding.semantic === false`). The SDK parses that flag
onto `QueryResult.embedding`:

```typescript
const result = await relata.query("HYBRID_SEARCH FROM Document QUERY 'graph retrieval' LIMIT 10");
if (result.embedding && !result.embedding.semantic) {
  console.log("lexical fallback:", result.embedding.mode, result.embedding.reason);
}
```

`EmbeddingFlag.mode` is `"semantic"`, `"lexical-fallback"` or `"caller-vector"`. The SDK is
silent by default: it logs a warning about the fallback only when you pass a `logger` (for
example `logger: new ConsoleLogger("my-app")`) to `createClient` or `Memory`. Set
`RELATA_QUERY_EMBED_POLICY=strict` on the server to refuse instead of falling back. See
[LLM and embedding](https://relatadb.dev/docs/guides/llm-embedding).

## Full-text search

```typescript
const hits = await relata.search({
  query: "alice",
  type: "Person",
  limit: 5,
  highlight: true,
  filters: { city: "Pune" },   // equality filters, applied server-side
  facets: ["city"],
});
console.log(hits.total, hits.estimatedTotalHits, hits.facets);
for (const hit of hits.hits) {
  console.log(hit.id, hit.score, hit.fields["name"], hit.snippet, hit.highlightSpans);
}
```

`SearchResponse` fields: `hits`, `total`, `estimatedTotalHits`, `facets`, `facetStats`,
`processingTimeMs`. `SearchHit` fields: `id`, `objectType`, `fields`, `score`, `highlights`,
`highlightSpans`, `snippet`, `definition`. Other options: `matchingStrategy` (`"any"` default,
`"all"`, `"last"`, `"frequency"`, `"boolean"`), `typoTolerance`, and `metric` / `weights`, which
route the request through hybrid fusion. `SearchResponse` has no `embedding` flag; use the SQL
form above to see it. `relata.multiSearch([{ query, type, limit }, ...])` sends several searches
in one call.

## The namespace door

`relata.namespace(name)` is a typed JSON door with no SQL on the client. `write()` is schemaless
(`POST /v1/ingest/auto` creates the type with inferred fields).

```typescript
const docs = relata.namespace("Document");
await docs.write([{ id: "d1", title: "Knowledge graphs 101", status: "published" }]);
const res = await docs.query({
  text: "graph retrieval",
  matchColumn: "title",
  filters: [{ field: "status", op: "eq", value: "published" }],
  limit: 10,
});
for (const row of res.rows) console.log(row["title"]);
```

`filters` take `{ field, op, value }` (ops `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`,
`in`, `between`) or an equality object. `rankBy` accepts the server's array forms, for example
`["bm25", "title", "..."]` or `["vector", "ann", "..."]`. `Namespace` also has `get(id)` and
`deleteAll()` (a tombstone retract, not a physical delete).

`SearchClient.fromClient(relata).query({ from, ... })` is the same door with two more options,
`queryVector` and `queryVectorModel`, for a caller-supplied query embedding with
`rankBy: ["vector", "ann", text]`, and `computeAttributes` for per-hit ranking signals.
`Namespace.query` does not take them.

## Hybrid, similarity and KNN

```typescript
import { VectorClient } from "@zysec-ai/relata-sdk";

const vectors = VectorClient.fromClient(relata);

const hits = await vectors.hybridSearch("Document", { queryText: "graph retrieval", k: 10 });
for (const row of hits) console.log(row["title"]);

const similar = await vectors.similarTo("Document", "d1", { k: 5 }); // SIMILAR TO over every _emb_* slot
const { embedding } = await vectors.embed("graph retrieval");          // POST /v1/embed
const nearest = await vectors.knnSearch("Document", "_emb_text", embedding, { k: 10 });
```

- `hybridSearch` emits `HYBRID_SEARCH FROM <type> QUERY '<text>' LIMIT <k>`; the server embeds
  the text. It takes `queryText` (required), `k`, `rerank`, `metric` and `weights`
  (`[graph, bm25, vector]`), plus `purpose`. It does not accept a caller embedding, and it
  resolves with plain rows without the `embedding` flag: use the SQL form above to see it.
- To supply your own query vector and skip the server embedder, pass `queryVector` (and
  optionally `queryVectorModel`) to `relata.query(sql, ...)` with a `HYBRID_SEARCH` or
  `RAG_RETRIEVE` statement.
- `knnSearch` orders by cosine distance over a named embedding slot.
- `embedBatch(texts)` embeds several texts in one call.

`RagClient.fromClient(relata).query(text, opts)` wraps `POST /v1/rag/query` with typed hits, and
warns on a lexical fallback the same way.

## Examples

[`examples/hybrid-search-quickstart.ts`](../examples/hybrid-search-quickstart.ts) ·
[`examples/multi-search.ts`](../examples/multi-search.ts)
