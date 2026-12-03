/**
 * #7183: client-correctness fixes, asserted on the request actually sent.
 *
 * - `graphql()` sends the purpose as the `x-relata-purpose` header (the only
 *   place the server reads a GraphQL purpose), and none when no purpose is set.
 * - `IngestClient.bulk({ durability: "sync" })` sends `X-Relata-Durability`
 *   on the plain `/v1/ingest` door, not only `/v1/ingest/bulk`.
 * - Graph and identity helpers default to the client's `defaultPurpose`.
 * - `queryWithParams` honours `dialect` and `queryVector` and rewrites `?`.
 * - A quota 429 is a `QuotaError`; a plain throttle is a `RateLimitedError`.
 * - `ResponseTooLargeError` / `ClientClosedError` are exported; `Memory`
 *   throws the shared error classes and has a default timeout.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  ClientClosedError,
  IngestClient,
  Memory,
  QuotaError,
  RateLimitedError,
  RelataClient,
  ResponseTooLargeError,
} from "./index.ts";
import { rewriteQuestionMarkParams } from "./_sql.ts";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

function recorder(
  respond: () => Response = () =>
    Response.json({ data: [], query_id: "q", elapsed_ms: 1 }),
): { fetch: typeof globalThis.fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: typeof url === "string" ? url : url.toString(),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return respond();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

// --- graphql purpose header -------------------------------------------------

test("graphql: sends the client default purpose as x-relata-purpose", async () => {
  const { fetch, calls } = recorder(() => Response.json({ data: [] }));
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "audit", fetch });
  await relata.graphql("{ Person { id } }");
  assert.equal(calls[0]?.url, "http://x/v1/graphql");
  assert.equal(calls[0]?.headers.get("x-relata-purpose"), "audit");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { query: "{ Person { id } }" });
});

test("graphql: a per-call purpose overrides the client default", async () => {
  const { fetch, calls } = recorder(() => Response.json({ data: [] }));
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "audit", fetch });
  await relata.graphql("{ Person { id } }", undefined, undefined, { purpose: "fraud" });
  assert.equal(calls[0]?.headers.get("x-relata-purpose"), "fraud");
});

test("graphql: no purpose header when no purpose is set", async () => {
  const { fetch, calls } = recorder(() => Response.json({ data: [] }));
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.graphql("{ Person { id } }");
  assert.equal(calls[0]?.headers.get("x-relata-purpose"), null);
});

// --- durability on the plain ingest door ------------------------------------

test("bulk: durability 'sync' reaches the plain /v1/ingest door", async () => {
  const { fetch, calls } = recorder(() => Response.json({ rows_queued: 1 }));
  const ingest = new IngestClient({ baseUrl: "http://x", purpose: "etl", fetch });
  await ingest.bulk("Order", [{ _pk: "o1" }], { durability: "sync", detectPacks: "none" });
  assert.equal(new URL(calls[0]?.url ?? "").pathname, "/v1/ingest");
  assert.equal(calls[0]?.headers.get("x-relata-durability"), "sync");
  assert.equal(calls[0]?.headers.get("x-detect-packs"), "none");
});

test("bulk: no durability header unless asked; envelope door still sends it", async () => {
  const { fetch, calls } = recorder(() => Response.json({ rows_queued: 1 }));
  const ingest = new IngestClient({ baseUrl: "http://x", purpose: "etl", fetch });
  await ingest.bulk("Order", [{ _pk: "o1" }]);
  await ingest.bulk("Order", [{ _pk: "o1" }], { durability: "sync", onConflict: "upsert" });
  assert.equal(calls[0]?.headers.get("x-relata-durability"), null);
  assert.equal(new URL(calls[1]?.url ?? "").pathname, "/v1/ingest/bulk");
  assert.equal(calls[1]?.headers.get("x-relata-durability"), "sync");
});

// --- helpers default to the client purpose ----------------------------------

test("graph and identity helpers use the client defaultPurpose", async () => {
  const { fetch, calls } = recorder();
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "fraud", fetch });
  await relata.graphPageRank("Person");
  await relata.graphSCC("Person");
  await relata.graphDijkstra("Person", "a", "b");
  await relata.identityCluster("alice@example.com");
  await relata.sameIdentity("a", "b");
  await relata.graphSCC("Person", "audit");
  const purposes = calls.map((c) => JSON.parse(c.body ?? "{}").purpose);
  assert.deepEqual(purposes, ["fraud", "fraud", "fraud", "fraud", "fraud", "audit"]);
});

test("graph helpers keep the analytics fallback when no purpose is configured", async () => {
  const { fetch, calls } = recorder();
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.graphSCC("Person");
  assert.equal(JSON.parse(calls[0]?.body ?? "{}").purpose, "analytics");
});

// --- queryWithParams ---------------------------------------------------------

test("queryWithParams: honours dialect, queryVector and rewrites ? placeholders", async () => {
  const { fetch, calls } = recorder();
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.queryWithParams("SELECT * FROM T WHERE a = ? AND b = '?' AND c = ?", [1, 2], {
    dialect: "sql",
    queryVector: [0.5, 1],
    queryVectorModel: "m1",
  });
  const body = JSON.parse(calls[0]?.body ?? "{}");
  assert.equal(body.sql, "SELECT * FROM T WHERE a = $1 AND b = '?' AND c = $2");
  assert.deepEqual(body.params, [1, 2]);
  assert.deepEqual(body.query_vector, [0.5, 1]);
  assert.equal(body.query_vector_model, "m1");
  assert.equal(body.purpose, "p");
  assert.equal(calls[0]?.headers.get("x-query-dialect"), "sql");
});

test("queryWithParams: no purpose set sends none", async () => {
  const { fetch, calls } = recorder();
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.queryWithParams("SELECT * FROM T WHERE id = $1", [1]);
  assert.equal("purpose" in JSON.parse(calls[0]?.body ?? "{}"), false);
});

test("rewriteQuestionMarkParams skips escaped quotes inside literals", () => {
  assert.equal(rewriteQuestionMarkParams("a = ? AND b = 'x\\'?' AND c = ?"),
    "a = $1 AND b = 'x\\'?' AND c = $2");
});

// --- 429 mapping ---------------------------------------------------------------

function problem429(body: Record<string, unknown>): typeof globalThis.fetch {
  return (async () => new Response(JSON.stringify(body), {
    status: 429,
    headers: { "content-type": "application/problem+json", "retry-after": "3" },
  })) as typeof globalThis.fetch;
}

for (const code of ["quota-exceeded", "upload-quota-exceeded", "REL_QUOTA"]) {
  test(`429 with code ${code} is a QuotaError, not a RateLimitedError`, async () => {
    const relata = new RelataClient({
      baseUrl: "http://x", defaultPurpose: "p", maxRetries: 0,
      fetch: problem429({ type: "about:blank", status: 429, detail: "quota", code }),
    });
    await assert.rejects(() => relata.query("SELECT 1"), (err: unknown) => {
      assert.ok(err instanceof QuotaError);
      assert.ok(!(err instanceof RateLimitedError));
      assert.equal(err.code, code);
      assert.equal(err.retryAfterSeconds, 3);
      return true;
    });
  });
}

test("429 rate-limited is a RateLimitedError", async () => {
  const relata = new RelataClient({
    baseUrl: "http://x", defaultPurpose: "p", maxRetries: 0,
    fetch: problem429({ type: "about:blank", status: 429, detail: "slow", code: "rate-limited" }),
  });
  await assert.rejects(() => relata.query("SELECT 1"), RateLimitedError);
});

// --- exports and Memory -------------------------------------------------------

test("ResponseTooLargeError and ClientClosedError are exported", () => {
  assert.equal(new ResponseTooLargeError(10).name, "ResponseTooLargeError");
  assert.equal(new ClientClosedError().name, "ClientClosedError");
});

test("Memory throws the shared typed errors", async () => {
  const memory = new Memory("http://x", {
    purpose: "agent",
    fetch: problem429({ type: "about:blank", status: 429, detail: "q", code: "quota-exceeded" }),
  });
  await assert.rejects(() => memory.add("note"), QuotaError);
  await memory.close();
});
