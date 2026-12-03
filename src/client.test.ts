/**
 * Tests for `RelataClient` — transport hardening, introspection methods,
 * QueryResult wire-shape normalisation, RFC 7807 error mapping, retry
 * behaviour, and X-Request-ID propagation.
 *
 * Uses Node's built-in `node:test` runner with an injected `fetch` mock
 * (no real HTTP).
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  AuthError,
  ConflictError,
  createClient,
  NotFoundError,
  PurposeError,
  RateLimitedError,
  RelataClient,
  RelataError,
  ServerError,
  ValidationError,
} from "./index.ts";

interface MockResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  bodyText?: string;
}

function mockFetch(
  responses: MockResponse[] | MockResponse,
): {
  fetch: typeof globalThis.fetch;
  calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | undefined }>;
} {
  const queue = Array.isArray(responses) ? [...responses] : [responses];
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | undefined }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlString = typeof url === "string" ? url : url.toString();
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = v;
    }
    calls.push({ url: urlString, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined });
    const next = queue.shift() ?? { status: 200, body: {} };
    const status = next.status ?? 200;
    const headerMap = new Headers(next.headers ?? {});
    headerMap.set("content-type", headerMap.get("content-type") ?? (status >= 400 ? "application/problem+json" : "application/json"));
    const bodyText = next.bodyText ?? (typeof next.body === "string" ? next.body : JSON.stringify(next.body ?? {}));
    return new Response(bodyText, { status, headers: headerMap });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

test("query: normalises the legacy rows-as-int wire shape", async () => {
  // Legacy shape: rows is an int count, no data array
  const { fetch } = mockFetch({
    body: {
      rows: 5,
      query_id: "q-1",
      elapsed_ms: 12,
    },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "analytics",
    fetch,
  });
  const result = await relata.query("SELECT * FROM Person LIMIT 5");
  assert.equal(result.rowCount, 0);
  assert.equal(result.rows.length, 0);
  assert.equal(result.queryId, "q-1");
  assert.equal(result.elapsedMs, 12);
});

test("query: normalises the rich data-array wire shape", async () => {
  // Rich shape: data is the row array
  const { fetch } = mockFetch({
    body: {
      data: [{ id: "p1", name: "Alice" }, { id: "p2", name: "Bob" }],
      columns: ["id", "name"],
      query_id: "q-2",
      elapsed_ms: 7,
      next_cursor: "100:row-id",
      truncated: false,
    },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "analytics",
    fetch,
  });
  const result = await relata.query<{ id: string; name: string }>(
    "SELECT id, name FROM Person",
  );
  assert.equal(result.rowCount, 2);
  assert.equal(result.rows[0]?.name, "Alice");
  assert.equal(result.rows[1]?.id, "p2");
  assert.deepEqual(result.columns, ["id", "name"]);
  assert.equal(result.nextCursor, "100:row-id");
  assert.equal(result.truncated, false);
});

test("query: sends the query without a purpose when none is set (#7183)", async () => {
  // PURPOSE is optional on the server; the client must not refuse client-side.
  const { fetch, calls } = mockFetch({ body: { data: [], query_id: "q", elapsed_ms: 1 } });
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.query("SELECT * FROM Person");
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { sql: "SELECT * FROM Person" });
});

// ---------------------------------------------------------------------------
// VF3 matcher-hint injection (#1189)
// ---------------------------------------------------------------------------

const MATCHER_CYPHER =
  "MATCH (a:Person)-[:KNOWS]->(b:Person)-[:KNOWS]->(c:Person) RETURN a, b, c";

test("query: matcher 'vf3' prefixes the hint comment", async () => {
  const { fetch, calls } = mockFetch({ body: { data: [], query_id: "q", elapsed_ms: 1 } });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.query(MATCHER_CYPHER, { matcher: "vf3" });
  const sent = JSON.parse(calls[0]!.body!) as { sql: string };
  assert.equal(sent.sql, `/*+ matcher=vf3 */ ${MATCHER_CYPHER}`);
});

test("query: matcher 'bfs' prefixes the hint comment", async () => {
  const { fetch, calls } = mockFetch({ body: { data: [], query_id: "q", elapsed_ms: 1 } });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.query(MATCHER_CYPHER, { matcher: "bfs" });
  const sent = JSON.parse(calls[0]!.body!) as { sql: string };
  assert.equal(sent.sql, `/*+ matcher=bfs */ ${MATCHER_CYPHER}`);
});

test("query: queryVector/queryVectorModel are sent as query_vector/query_vector_model", async () => {
  const { fetch, calls } = mockFetch({ body: { data: [], query_id: "q", elapsed_ms: 1 } });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.query("SELECT 1", { queryVector: [0.25, -1, 3], queryVectorModel: "m1" });
  const sent = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
  assert.deepEqual(sent["query_vector"], [0.25, -1, 3]);
  assert.equal(sent["query_vector_model"], "m1");
});

test("query: vector fields are omitted when not supplied", async () => {
  const { fetch, calls } = mockFetch({ body: { data: [], query_id: "q", elapsed_ms: 1 } });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.query("SELECT 1");
  const sent = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
  assert.ok(!("query_vector" in sent));
  assert.ok(!("query_vector_model" in sent));
});

test("query: matcher 'auto' and omitted send the query unchanged", async () => {
  const { fetch, calls } = mockFetch([
    { body: { data: [], query_id: "q", elapsed_ms: 1 } },
    { body: { data: [], query_id: "q", elapsed_ms: 1 } },
  ]);
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.query(MATCHER_CYPHER, { matcher: "auto" });
  await relata.query(MATCHER_CYPHER);
  assert.equal((JSON.parse(calls[0]!.body!) as { sql: string }).sql, MATCHER_CYPHER);
  assert.equal((JSON.parse(calls[1]!.body!) as { sql: string }).sql, MATCHER_CYPHER);
});

test("queryWithParams: matcher hint is injected alongside params", async () => {
  const { fetch, calls } = mockFetch({ body: { data: [], query_id: "q", elapsed_ms: 1 } });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch });
  await relata.queryWithParams(MATCHER_CYPHER, [], { matcher: "vf3" });
  const sent = JSON.parse(calls[0]!.body!) as { sql: string };
  assert.equal(sent.sql, `/*+ matcher=vf3 */ ${MATCHER_CYPHER}`);
});

test("stats / version / ready / ingestDocument: map wire shapes", async () => {
  const queue: MockResponse[] = [
    {
      body: {
        records: 10,
        states: 100,
        snapshot_rows: 5,
        log_leaves: 2,
        tokens: 8,
      },
    },
    {
      body: {
        version: "1.1.0",
        commit: "abc123",
        profile: "server",
        schema_version: "v3",
        features: ["memory", "mcp"],
      },
    },
    {
      body: { is_ready: true, status: "ok", reason: null },
    },
    {
      body: {
        task_id: "t-1",
        rows_queued: 2,
        rows_rejected: 0,
        errors: [],
        queue_depth: 2,
      },
    },
  ];
  const { fetch, calls } = mockFetch(queue);
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "analytics",
    fetch,
  });

  const stats = await relata.stats();
  assert.equal(stats.records, 10);
  assert.equal(stats.states, 100);
  assert.equal(stats.tokens, 8);

  const version = await relata.version();
  assert.equal(version.version, "1.1.0");
  assert.equal(version.commit, "abc123");
  assert.deepEqual(version.features, ["memory", "mcp"]);

  const ready = await relata.ready();
  assert.equal(ready.isReady, true);
  assert.equal(ready.status, "ok");

  const documentRows = [
    { _type: "DocumentSource", _pk: "doc-1", uri: "file://report.pdf" },
    { _type: "DocumentChunk", _pk: "chunk-1", source_id: "doc-1", text: "hello" },
  ];
  const ingest = await relata.ingestDocument(documentRows);
  assert.equal(ingest.taskId, "t-1");
  assert.equal(ingest.rowsQueued, 2);
  assert.equal(ingest.rowsRejected, 0);
  assert.equal(ingest.queueDepth, 2);

  // Verify the paths
  assert.equal(calls[0]?.url, "http://x/v1/system/stats");
  assert.equal(calls[1]?.url, "http://x/version");
  assert.equal(calls[2]?.url, "http://x/health/ready");
  assert.equal(calls[3]?.url, "http://x/v1/ingest/bulk");
  // Verify the ingest payload
  assert.deepEqual(JSON.parse(calls[3]?.body ?? "{}"), {
    objects: documentRows,
    queued: true,
    purpose: "analytics",
  });
});

test("ingestDocumentStatus preserves every server task outcome and GET path", async () => {
  const { fetch, calls } = mockFetch([
    {
      body: {
        task_id: "t-1",
        status: "partial",
        rows_total: 4,
        rows_written: 3,
        rows_dropped: 1,
        drop_reasons: ["write-failed"],
        error: { code: "partial_write", retryable: false },
        partial_result: { accepted_ids: ["chunk-1"] },
        _relata_write_token: { wall_ns: 123, counter: 0 },
      },
    },
    { body: { task_id: "t-2", status: "partial" } },
    { body: { task_id: "t-3", status: "failed" } },
    { body: { task_id: "t-4", status: "pending" } },
    { body: { task_id: "t-5" } },
    { body: { task_id: "t-6", status: "uncertain", outcome_uncertain: true, retryable: false, rows_written: 1, rows_dropped: 0, drop_reasons: ["WAL acknowledgement lost"] } },
    { body: { task_id: "t-7", status: "incomplete", code: "derived-write-incomplete", derived_error: "vector projection failed", retryable: false, rows_written: 2, rows_dropped: 1 } },
    { body: { task_id: "t-8", status: "pending", code: "derived-write-incomplete", derived_error: "vector projection failed", retryable: false, rows_written: 1, rows_dropped: 0 } },
  ]);
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "analytics",
    fetch,
  });
  const status = await relata.ingestDocumentStatus("t-1");
  assert.equal(status.taskId, "t-1");
  assert.equal(status.status, "partial");
  assert.equal(status.rowsTotal, 4);
  assert.equal(status.rowsWritten, 3);
  assert.equal(status.rowsDropped, 1);
  assert.deepEqual(status.extensions, {
    error: { code: "partial_write", retryable: false },
    partial_result: { accepted_ids: ["chunk-1"] },
  });
  assert.deepEqual(status.dropReasons, ["write-failed"]);
  assert.deepEqual(status.writeToken, { wallNs: 123, counter: 0 });
  assert.equal((await relata.ingestDocumentStatus("t-2")).status, "partial");
  assert.equal((await relata.ingestDocumentStatus("t-3")).status, "failed");
  assert.equal((await relata.ingestDocumentStatus("t-4")).status, "pending");
  assert.equal((await relata.ingestDocumentStatus("t-5")).status, "pending");
  const uncertain = await relata.ingestDocumentStatus("t-6");
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.outcomeUncertain, true);
  assert.equal(uncertain.retryable, false);
  assert.equal(uncertain.rowsWritten, 1);
  assert.equal(uncertain.rowsDropped, 0);
  assert.deepEqual(uncertain.dropReasons, ["WAL acknowledgement lost"]);
  const incomplete = await relata.ingestDocumentStatus("t-7");
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.code, "derived-write-incomplete");
  assert.equal(incomplete.derivedError, "vector projection failed");
  assert.equal(incomplete.retryable, false);
  assert.equal(incomplete.rowsWritten, 2);
  assert.equal(incomplete.rowsDropped, 1);
  const pendingDerived = await relata.ingestDocumentStatus("t-8");
  assert.equal(pendingDerived.status, "pending");
  assert.equal(pendingDerived.code, "derived-write-incomplete");
  assert.equal(pendingDerived.derivedError, "vector projection failed");
  assert.equal(pendingDerived.retryable, false);
  // GET path encodes the task id.
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[0]?.url, "http://x/v1/ingest/tasks/t-1");
});

test("ingestDocument encodes bigint fields as exact JSON integers", async () => {
  const { fetch, calls } = mockFetch({
    body: { task_id: "exact-int", rows_queued: 1, rows_rejected: 0, errors: [], queue_depth: 1 },
  });
  const client = new RelataClient({ baseUrl: "http://x", fetch });
  await client.ingestDocument([{
    _type: "StructuredRecord",
    _pk: "exact-int",
    exact_int64: 9_007_199_254_740_993n,
  }]);
  assert.match(calls[0]!.body as string, /"exact_int64":9007199254740993/);
});

test("transport: auto-generates X-Request-ID per request", async () => {
  const { fetch, calls } = mockFetch([
    { body: { status: "ok", profile: "free", node_id: "n1" } },
    { body: { status: "ok", profile: "free", node_id: "n1" } },
  ]);
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.health();
  await relata.health();
  const r1 = calls[0]?.headers["x-request-id"];
  const r2 = calls[1]?.headers["x-request-id"];
  assert.ok(typeof r1 === "string" && r1.length > 0, "first request id present");
  assert.ok(typeof r2 === "string" && r2.length > 0, "second request id present");
  assert.notEqual(r1, r2, "request ids should differ per attempt");
});

test("transport: caller-supplied X-Request-ID is respected", async () => {
  const { fetch, calls } = mockFetch({
    body: { status: "ok", profile: "free", node_id: "n1" },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    fetch,
    headers: { "X-Request-ID": "pinned-abc" },
  });
  await relata.health();
  assert.equal(calls[0]?.headers["x-request-id"], "pinned-abc");
});

test("transport: tenant / actingAs / delegatedBy become request headers", async () => {
  const { fetch, calls } = mockFetch({
    body: { status: "ok", profile: "free", node_id: "n1" },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    fetch,
    tenant: "acme",
    actingAs: "user-bob",
    delegatedBy: "user-alice",
  });
  await relata.health();
  assert.equal(calls[0]?.headers["x-relata-tenant-id"], "acme");
  assert.equal(calls[0]?.headers["x-acting-as"], "user-bob");
  assert.equal(calls[0]?.headers["x-delegated-by"], "user-alice");
});

test("appendEvent sends the generic event contract and maps its receipt", async () => {
  const { fetch, calls } = mockFetch({
    status: 201,
    body: {
      event_id: "evt_abc",
      object_type: "DocumentUsageEvent",
      status: "accepted",
      durability: "local_wal_sync",
    },
  });
  const client = new RelataClient({ baseUrl: "http://x", fetch, tenant: "tenant-a" });
  const receipt = await client.appendEvent({
    object_type: "DocumentUsageEvent",
    idempotency_key: "answer-1:citation",
    target: { object_type: "DocumentSource", key: "report_id", value: "rpt-1" },
    purpose: "rag-usage",
    attributes: { cited: true },
  });
  assert.equal(calls[0]?.url, "http://x/v1/ingest/events");
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.headers["x-relata-tenant-id"], "tenant-a");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
    object_type: "DocumentUsageEvent",
    idempotency_key: "answer-1:citation",
    target: { object_type: "DocumentSource", key: "report_id", value: "rpt-1" },
    purpose: "rag-usage",
    attributes: { cited: true },
  });
  assert.deepEqual(receipt, {
    eventId: "evt_abc",
    objectType: "DocumentUsageEvent",
    status: "accepted",
    durability: "local_wal_sync",
  });
});

test("retry: retries on 503 then succeeds", async () => {
  const { fetch, calls } = mockFetch([
    { status: 503, body: { error: "shedding" } },
    { status: 503, body: { error: "shedding" } },
    { body: { status: "ok", profile: "free", node_id: "n1" } },
  ]);
  const relata = new RelataClient({
    baseUrl: "http://x",
    fetch,
    maxRetries: 3,
    retryBackoffMs: 1, // fast for tests
  });
  const result = await relata.health();
  assert.equal(result.status, "ok");
  assert.equal(calls.length, 3, "should have retried twice then succeeded");
});

test("retry: does NOT retry on 401 (non-retryable)", async () => {
  const { fetch, calls } = mockFetch([
    { status: 401, body: { error: "invalid token" } },
  ]);
  const relata = new RelataClient({
    baseUrl: "http://x",
    fetch,
    maxRetries: 3,
    retryBackoffMs: 1,
  });
  await assert.rejects(
    () => relata.health(),
    (err: unknown) => err instanceof AuthError,
  );
  assert.equal(calls.length, 1, "should NOT retry on 401");
});

test("retry (#2489): POST is NOT retried on 503 — irreversible-op guard", async () => {
  // POST /v1/query with a retryable 503 must surface immediately: a gateway
  // timeout after commit risks double-execution of irreversible operations.
  // Non-idempotent requests are not retried, matching the Go SDK policy.
  const { fetch, calls } = mockFetch([
    { status: 503, body: { error: "shedding" } },
  ]);
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "analytics",
    fetch,
    maxRetries: 3,
    retryBackoffMs: 1,
  });
  await assert.rejects(
    () => relata.query("POST /v1/query is non-idempotent"),
    (err: unknown) => err instanceof ServerError,
  );
  assert.equal(calls.length, 1, "POST must NOT be retried on 503 (#2489)");
  assert.equal(calls[0]?.method, "POST");
});

test("retry (#2489): GET is still retried on 503 (idempotent)", async () => {
  const { fetch, calls } = mockFetch([
    { status: 503, body: { error: "shedding" } },
    { status: 200, body: { status: "ok", profile: "free", node_id: "n1" } },
  ]);
  const relata = new RelataClient({
    baseUrl: "http://x",
    fetch,
    maxRetries: 3,
    retryBackoffMs: 1,
  });
  const r = await relata.health();
  assert.equal(r.status, "ok");
  assert.equal(calls.length, 2, "GET should be retried once then succeed");
  assert.equal(calls[0]?.method, "GET");
});

test("retry: retries on network errors (raw throw) then succeeds", async () => {
  let attempt = 0;
  const calls: unknown[] = [];
  const fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    attempt++;
    calls.push({ url: url.toString(), attempt });
    if (attempt < 3) {
      throw new TypeError("connect ECONNREFUSED");
    }
    return new Response(
      JSON.stringify({ status: "ok", profile: "free", node_id: "n1" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof globalThis.fetch;
  const relata = new RelataClient({
    baseUrl: "http://x",
    fetch,
    maxRetries: 3,
    retryBackoffMs: 1,
  });
  const result = await relata.health();
  assert.equal(result.status, "ok");
  assert.equal(attempt, 3, "should have retried twice then succeeded");
});

test("RFC 7807: NotFoundError (404) carries code + requestId", async () => {
  const { fetch } = mockFetch({
    status: 404,
    body: {
      type: "https://relata.dev/errors/not-found",
      title: "Not Found",
      code: "not-found",
      detail: "Object 'person-xyz' does not exist",
      retryable: false,
      request_id: "req-9",
    },
    headers: { "x-request-id": "req-9" },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "analytics",
    fetch,
  });
  await assert.rejects(
    () => relata.query("SELECT * FROM Person WHERE id = 'person-xyz'"),
    (err: unknown) => {
      assert.ok(err instanceof NotFoundError);
      const e = err as NotFoundError;
      assert.equal(e.code, "not-found");
      assert.equal(e.typeUrl, "https://relata.dev/errors/not-found");
      assert.equal(e.retryable, false);
      assert.equal(e.requestId, "req-9");
      assert.match(e.message, /person-xyz/);
      return true;
    },
  );
});

test("RFC 7807: ConflictError (409) + ValidationError (422) classification", async () => {
  // 409
  const f1 = mockFetch({
    status: 409,
    body: { detail: "version conflict", code: "conflict" },
  });
  const r1 = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch: f1.fetch });
  await assert.rejects(
    () => r1.query("SELECT * FROM Person"),
    (err: unknown) => err instanceof ConflictError,
  );
  // 422
  const f2 = mockFetch({
    status: 422,
    body: { detail: "field required", code: "invalid-document" },
  });
  const r2 = new RelataClient({ baseUrl: "http://x", defaultPurpose: "p", fetch: f2.fetch });
  await assert.rejects(
    () => r2.query("SELECT * FROM Person"),
    (err: unknown) => err instanceof ValidationError,
  );
});

test("RFC 7807: RateLimitedError (429) surfaces retryAfter from header", async () => {
  // #7183: a plain throttle is a RateLimitedError; quota codes are QuotaError.
  const { fetch } = mockFetch({
    status: 429,
    body: { detail: "too many requests", code: "rate-limited" },
    headers: { "retry-after": "30" },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "p",
    fetch,
  });
  await assert.rejects(
    () => relata.query("SELECT * FROM Person"),
    (err: unknown) => {
      assert.ok(err instanceof RateLimitedError);
      assert.ok(err instanceof RelataError);
      // QuotaError is the parent of RateLimitedError
      const e = err as RateLimitedError;
      assert.equal(e.retryAfterSeconds, 30);
      return true;
    },
  );
});

test("RFC 7807: 400 with 'purpose' in detail surfaces PurposeError", async () => {
  const { fetch } = mockFetch({
    status: 400,
    body: {
      detail: "purpose is required",
      code: "REL_PURPOSE",
    },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "p",
    fetch,
  });
  await assert.rejects(
    () => relata.query("SELECT * FROM Person"),
    (err: unknown) => err instanceof PurposeError,
  );
});

test("RFC 7807: 5xx with retryable=true surfaces ServerError carrying retryable", async () => {
  const { fetch } = mockFetch({
    status: 502,
    body: { detail: "bad gateway", retryable: true },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "p",
    fetch,
    maxRetries: 0, // don't retry — just classify
  });
  await assert.rejects(
    () => relata.query("SELECT * FROM Person"),
    (err: unknown) => {
      assert.ok(err instanceof ServerError);
      assert.equal((err as ServerError).retryable, true);
      return true;
    },
  );
});

test("createClient: factory wires options through to RelataClient", async () => {
  const { fetch, calls } = mockFetch({
    body: { status: "ok", profile: "free", node_id: "n1" },
  });
  const relata = createClient("http://x/", {
    bearerToken: "tok",
    defaultPurpose: "p",
    tenant: "t",
    fetch,
  });
  await relata.health();
  assert.equal(calls[0]?.url, "http://x/health", "trailing slash stripped");
  assert.equal(calls[0]?.headers["authorization"], "Bearer tok");
  assert.equal(calls[0]?.headers["x-relata-tenant-id"], "t");
});

// ---------------------------------------------------------------------------
// search() — #670
// ---------------------------------------------------------------------------

test("search: maps wire shape to SearchResponse", async () => {
  const { fetch, calls } = mockFetch({
    body: {
      hits: [
        {
          id: "p1",
          object_type: "Person",
          fields: { name: "Alice Smith" },
          score: 1.23,
          highlights: { name: "<em>Alice</em> Smith" },
        },
      ],
      total: 1,
      facets: { tenant_id: { EUROPOL: 1 } },
      processing_time_ms: 5,
    },
  });
  const relata = new RelataClient({
    baseUrl: "http://x",
    defaultPurpose: "p",
    fetch,
  });
  const result = await relata.search({ query: "alice smith", type: "Person", limit: 10 });
  assert.equal(result.total, 1);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.id, "p1");
  assert.equal(result.hits[0]?.objectType, "Person");
  assert.ok(Math.abs((result.hits[0]?.score ?? 0) - 1.23) < 0.001);
  assert.equal(result.hits[0]?.highlights["name"], "<em>Alice</em> Smith");
  assert.equal(result.processingTimeMs, 5);
  // verify request body
  const sentBody = JSON.parse(calls[0]?.body as string);
  assert.equal(sentBody.query, "alice smith");
  assert.equal(sentBody.type, "Person");
  assert.equal(sentBody.limit, 10);
  assert.equal("metric" in sentBody, false);
  assert.equal("weights" in sentBody, false);
});

test("search: passes metric/weights so the server routes through HYBRID_SEARCH (#2672)", async () => {
  const { fetch, calls } = mockFetch({
    body: { hits: [], total: 0, facets: {}, processing_time_ms: 1 },
  });
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.search({
    query: "alice smith",
    type: "Person",
    metric: "cosine",
    weights: [0, 0.5, 0.5],
  });
  const sentBody = JSON.parse(calls[0]?.body as string);
  assert.equal(sentBody.metric, "cosine");
  assert.deepEqual(sentBody.weights, [0, 0.5, 0.5]);
});

test("resolveIdentity: omits MODE by default, supports canonical/fuse", async () => {
  const { fetch, calls } = mockFetch([
    { body: { rows: [] } },
    { body: { rows: [] } },
    { body: { rows: [] } },
  ]);
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.resolveIdentity("alice@example.com");
  assert.equal(
    JSON.parse(calls[0]?.body as string).sql,
    "RESOLVE_IDENTITY('alice@example.com')",
  );

  await relata.resolveIdentity("alice@example.com", "analytics", "canonical");
  assert.equal(
    JSON.parse(calls[1]?.body as string).sql,
    "RESOLVE_IDENTITY('alice@example.com', MODE => 'canonical')",
  );

  await relata.resolveIdentity("alice@example.com", "analytics", "fuse");
  assert.equal(
    JSON.parse(calls[2]?.body as string).sql,
    "RESOLVE_IDENTITY('alice@example.com', MODE => 'fuse')",
  );
});

test("sameIdentity: decodes the `match` verdict and emits SAME_IDENTITY SQL (#2246)", async () => {
  const { fetch, calls } = mockFetch({
    body: {
      data: [{ match: true, confidence: 0.9, evidence: "direct_link(same_person)" }],
      columns: ["match", "confidence", "evidence"],
    },
  });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "analytics", fetch });
  const verdict = await relata.sameIdentity("+111", "a@b.com");
  assert.equal(verdict, true);
  const sent = JSON.parse(calls[0]?.body as string);
  assert.equal(sent.purpose, "analytics");
  assert.equal(sent.sql, "SAME_IDENTITY('+111', 'a@b.com')");

  // Disjoint pair → match=false → false; missing data → false.
  const { fetch: f2 } = mockFetch({ body: { data: [{ match: false, confidence: 0, evidence: "no_evidence" }] } });
  const r2 = new RelataClient({ baseUrl: "http://x", defaultPurpose: "analytics", fetch: f2 });
  assert.equal(await r2.sameIdentity("x", "y"), false);
  const { fetch: f3 } = mockFetch({ body: { data: [] } });
  const r3 = new RelataClient({ baseUrl: "http://x", defaultPurpose: "analytics", fetch: f3 });
  assert.equal(await r3.sameIdentity("x", "y"), false);
});

// ---------------------------------------------------------------------------
// #2249 — FinINT trace ops
// ---------------------------------------------------------------------------

test("createRule: attaches purpose as a query param and requires one", async () => {
  const { fetch, calls } = mockFetch({ body: { id: "r1" } });
  const relata = new RelataClient({ baseUrl: "http://x", defaultPurpose: "audit", fetch });
  await relata.createRule({ name: "r1", condition_sql: "age > 18", target_type: "Person" });
  assert.ok(calls[0]?.url.includes("/v1/rules?purpose=audit"));

  const { fetch: fetch2 } = mockFetch({ body: {} });
  const noPurpose = new RelataClient({ baseUrl: "http://x", fetch: fetch2 });
  await assert.rejects(
    () => noPurpose.createRule({ name: "r1", condition_sql: "age > 18", target_type: "Person" }),
    PurposeError,
  );
});

test("suppressRule: sends entity_id, not a bare pattern", async () => {
  const { fetch, calls } = mockFetch({ body: { rule_id: "r1" } });
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.suppressRule("r1", "entity-42", { condition: "known FP" });
  assert.deepEqual(JSON.parse(calls[0]?.body as string), {
    entity_id: "entity-42",
    condition: "known FP",
  });
});


test("submitAlert preserves identity and maps durable duplicate receipt", async () => {
  const { fetch, calls } = mockFetch({ status: 200, body: {
    alert_id: "alert-stable", status: "duplicate", durability: "local_wal_sync",
  }});
  const client = new RelataClient({ baseUrl: "http://x", fetch, tenant: "tenant-a" });
  const request = { matched_key: "_pk", idempotency_key: "run-1", purpose: "detection", alert_type: "app-signal",
    severity: "high", matched_type: "Event", matched_row_id: "row-1", context: { count: 2 } };
  const receipt = await client.submitAlert(request);
  assert.equal(calls[0]?.url, "http://x/v1/alerts");
  assert.equal(calls[0]?.headers["x-relata-tenant-id"], "tenant-a");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), request);
  assert.deepEqual(receipt, { alertId: "alert-stable", status: "duplicate", durability: "local_wal_sync" });
});

test("RelataClient.recall posts to POST /v1/memory/recall", async () => {
  const { fetch, calls } = mockFetch([{ body: { rows: [] } }]);
  const relata = new RelataClient({ baseUrl: "http://x", fetch });
  await relata.recall("hello", { top_k: 3, purpose: "p" });
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.url, "http://x/v1/memory/recall");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { q: "hello", top_k: 3, purpose: "p" });
});
