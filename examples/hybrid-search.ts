/**
 * hybrid-search.ts — BM25 + vector fusion via `VectorClient.hybridSearch()` (#2678).
 *
 * `HYBRID_SEARCH` is the operator that makes Relata more than "yet another
 * vector DB" or "yet another BM25 engine": the query text drives the BM25 leg
 * and a query vector drives the vector leg, and the server fuses the rankings
 * via reciprocal rank fusion (ADR-175). `hybridSearch()` lets the server embed
 * the text; `query(sql, { queryVector })` passes a ready vector instead, so
 * the server makes no embedding call (ADR-0309).
 *
 * This walkthrough embeds a few short texts (`POST /v1/embed`, #1172), writes
 * them into a `Document` namespace with the embedding pre-computed in the
 * `_emb_text` slot (the caller-supplied convention, see
 * `docs/src/end-users/search.md`), then runs the search twice — server-embedded
 * text, and the same SQL with a caller-supplied query vector.
 *
 * Run:
 *   RELATA_TOKEN=<api key from `relata token create`> \
 *     node --experimental-strip-types examples/hybrid-search.ts
 */

import { createClient, VectorClient } from "../src/index.ts";
import { buildHybridSearchSql } from "../src/vectors.ts";
import { banner, exitOnRelataError, loadEnv, out, step } from "./_helpers.ts";

const { url, token } = loadEnv();
const relata = createClient(url, { bearerToken: token, defaultPurpose: "rag" });
const vectors = VectorClient.fromClient(relata);

const DOCS: { id: string; title: string; body: string }[] = [
  {
    id: "doc-1",
    title: "Knowledge graphs 101",
    body: "An introduction to entities, edges, and graph retrieval.",
  },
  {
    id: "doc-2",
    title: "Vector search at scale",
    body: "HNSW indexes and approximate nearest neighbour retrieval.",
  },
  {
    id: "doc-3",
    title: "Bi-temporal databases",
    body: "Tracking valid time and system time for auditable history.",
  },
];

function printHits(hits: Record<string, unknown>[]): void {
  for (const row of hits) {
    const score = typeof row["_score"] === "number" ? row["_score"] : 0;
    out(`  score=${score.toFixed(4)}  ${String(row["title"] ?? "")}`);
  }
}

async function main(): Promise<void> {
  banner("1. Embed + ingest 3 Documents (schemaless write)");
  const rows: Record<string, unknown>[] = [];
  for (const doc of DOCS) {
    const { embedding } = await vectors.embed(doc.body);
    rows.push({ ...doc, _emb_text: embedding });
  }
  await relata.namespace("Document").write(rows);
  out(`  wrote ${rows.length} rows with pre-computed _emb_text embeddings`);

  step("2. hybridSearch: queryText='graph retrieval' (server embeds the text)");
  printHits(await vectors.hybridSearch("Document", { queryText: "graph retrieval", k: 5 }));

  step("3. Same search with a caller-supplied query vector (no server embedding call)");
  const { embedding: queryVector } = await vectors.embed("graph retrieval with vectors");
  const fused = await relata.query<Record<string, unknown>>(
    buildHybridSearchSql("Document", "graph retrieval", { k: 5 }),
    { queryVector },
  );
  printHits(fused.rows);
}

await main().catch(exitOnRelataError);
