/**
 * Unit tests for ObjectClient.get / .delete / .list (#1171).
 * Uses a mock fetch so no live server is required.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ObjectClient } from "./objects.ts";
import { PreconditionFailedError } from "./errors.ts";

function makeClient(
  responses: Array<{ status: number; body: unknown }>,
): ObjectClient {
  let idx = 0;
  const fakeFetch = async (_url: string, _init?: RequestInit): Promise<Response> => {
    const r = responses[idx++] ?? { status: 500, body: { error: "no more mocks" } };
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: { "Content-Type": "application/json" },
    });
  };

  return new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "test-token",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
}

test("ObjectClient.get: returns the object when found", async () => {
  const obj = { id: "p1", name: "Alice" };
  const client = makeClient([{ status: 200, body: obj }]);
  const result = await client.get("Person", "p1");
  assert.deepEqual(result, obj);
});

test("ObjectClient.get: returns null for a missing object (404)", async () => {
  const client = makeClient([{ status: 404, body: { error: "not found" } }]);
  const result = await client.get("Person", "missing");
  assert.equal(result, null);
});

test("ObjectClient.delete: returns the delete receipt", async () => {
  const receipt = { deleted: true, id: "p1" };
  const client = makeClient([{ status: 200, body: receipt }]);
  const result = await client.delete("Person", "p1");
  assert.deepEqual(result, receipt);
});

test("ObjectClient.list: returns paginated results", async () => {
  const page = { items: [{ id: "p1" }, { id: "p2" }], cursor: "next", total: 10 };
  const client = makeClient([{ status: 200, body: page }]);
  const result = await client.list("Person", { limit: 2 });
  assert.equal(result.items.length, 2);
  assert.equal(result.cursor, "next");
  assert.equal(result.total, 10);
});

test("ObjectClient.list: returns empty items when none exist", async () => {
  const client = makeClient([{ status: 200, body: { items: [] } }]);
  const result = await client.list("Person");
  assert.deepEqual(result.items, []);
});

test("ObjectClient.get: rethrows non-404 errors", async () => {
  const client = makeClient([{ status: 500, body: { error: "internal error" } }]);
  await assert.rejects(() => client.get("Person", "p1"));
});

// ---- #5766 / #5767: conditional writes and atomic commit bundles ----

function capturingClient(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): { client: ObjectClient; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    purpose: "audit",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  return { client, calls };
}

function headerOf(init: RequestInit, name: string): string | undefined {
  const h = init.headers as Record<string, string>;
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : h[key];
}

test("ObjectClient.upsert: ifAbsent sends PUT with If-None-Match: *", async () => {
  const { client, calls } = capturingClient(201, { type: "Doc", id: "a", version: 7 });
  const out = await client.upsert("Doc", "a", { n: "x" }, { ifAbsent: true });
  assert.equal(out["version"], 7);
  assert.equal(calls[0]!.init.method, "PUT");
  assert.ok(calls[0]!.url.endsWith("/v1/objects/Doc/a?purpose=audit"), calls[0]!.url);
  assert.equal(headerOf(calls[0]!.init, "if-none-match"), "*");
  assert.deepEqual(JSON.parse(calls[0]!.init.body as string), { n: "x" });
});

test("ObjectClient.upsert: expectedVersion sends If-Match and a lost race throws PreconditionFailedError", async () => {
  const { client, calls } = capturingClient(
    412,
    {
      type: "https://relatadb.dev/errors/precondition-failed",
      status: 412,
      detail: "'Doc/a' is at version 42, expected 41",
      code: "precondition-failed",
      current_version: 42,
      failed_operation: 0,
    },
    { ETag: '"42"' },
  );
  await assert.rejects(
    () => client.upsert("Doc", "a", { n: "x" }, { expectedVersion: 41 }),
    (err: unknown) => {
      assert.ok(err instanceof PreconditionFailedError);
      assert.equal(err.statusCode, 412);
      assert.equal(err.currentVersion, 42);
      assert.equal(err.failedOperation, 0);
      assert.equal(err.code, "precondition-failed");
      return true;
    },
  );
  assert.equal(headerOf(calls[0]!.init, "if-match"), '"41"');
});

test("ObjectClient.upsert: the two preconditions are mutually exclusive", async () => {
  const { client } = capturingClient(200, {});
  await assert.rejects(
    () => client.upsert("Doc", "a", {}, { expectedVersion: 1, ifAbsent: true }),
    TypeError,
  );
});

test("ObjectClient.upsert: without a precondition it still uses /v1/ingest", async () => {
  const { client, calls } = capturingClient(200, { rows_queued: 1 });
  await client.upsert("Doc", "a", { n: "x" });
  assert.equal(calls[0]!.init.method, "POST");
  assert.ok(calls[0]!.url.includes("/v1/ingest?"), calls[0]!.url);
});

test("ObjectClient.delete: expectedVersion is a conditional DELETE", async () => {
  const { client, calls } = capturingClient(200, { deleted: true, version: 9, commitId: "c" });
  await client.delete("Doc", "a", { expectedVersion: 8 });
  assert.equal(calls[0]!.init.method, "DELETE");
  assert.equal(headerOf(calls[0]!.init, "if-match"), '"8"');
  const plain = capturingClient(200, { deleted: true });
  await plain.client.delete("Doc", "a");
  assert.equal(headerOf(plain.calls[0]!.init, "if-match"), undefined);
});

test("ObjectClient.get: exposes the monotonic _version", async () => {
  const { client } = capturingClient(200, { id: "a", _version: 5 });
  const row = await client.get("Doc", "a");
  assert.equal(row?.["_version"], 5);
});

test("ObjectClient.commit: posts the bundle with the idempotency key", async () => {
  const { client, calls } = capturingClient(200, {
    commitId: "c1",
    operations: [{ op: "update", type: "Doc", id: "a", version: 3 }],
    replayed: false,
  });
  const out = await client.commit(
    [{ op: "update", type: "Doc", id: "a", expectedVersion: 2, data: { n: "y" } }],
    { idempotencyKey: "k1" },
  );
  assert.equal(out.commitId, "c1");
  assert.equal(calls[0]!.init.method, "POST");
  assert.ok(calls[0]!.url.endsWith("/v1/commit"));
  assert.deepEqual(JSON.parse(calls[0]!.init.body as string), {
    operations: [{ op: "update", type: "Doc", id: "a", expectedVersion: 2, data: { n: "y" } }],
    idempotencyKey: "k1",
    purpose: "audit",
  });
});

test("ObjectClient.commit: a failed bundle reports the failing operation", async () => {
  const { client } = capturingClient(412, {
    status: 412,
    detail: "missing",
    code: "precondition-failed",
    current_version: null,
    failed_operation: 2,
  });
  await assert.rejects(
    () => client.commit([{ op: "delete", type: "Doc", id: "z" }]),
    (err: unknown) => {
      assert.ok(err instanceof PreconditionFailedError);
      assert.equal(err.currentVersion, null);
      assert.equal(err.failedOperation, 2);
      return true;
    },
  );
});

test("ObjectClient.changes: sends cursor/limit/type/start to /v1/changes", async () => {
  const seen: string[] = [];
  const fakeFetch = async (url: string, _init?: RequestInit): Promise<Response> => {
    seen.push(String(url));
    return new Response(
      JSON.stringify({ feedId: "f", events: [], nextCursor: "f:3", hasMore: false, head: 3, withheld: 0 }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  const page = await client.changes({ cursor: "f:2", limit: 50, type: "Doc" });
  assert.equal(page.nextCursor, "f:3");
  const url = new URL(seen[0]!);
  assert.equal(url.pathname, "/v1/changes");
  assert.equal(url.searchParams.get("cursor"), "f:2");
  assert.equal(url.searchParams.get("limit"), "50");
  assert.equal(url.searchParams.get("type"), "Doc");
  await client.changes({ start: "latest" });
  assert.equal(new URL(seen[1]!).search, "?start=latest");
});

test("ObjectClient.changePages: follows hasMore until caught up", async () => {
  const cursors: Array<string | null> = [];
  const fakeFetch = async (url: string, _init?: RequestInit): Promise<Response> => {
    const cursor = new URL(String(url)).searchParams.get("cursor");
    cursors.push(cursor);
    const page =
      cursor === null
        ? { feedId: "f", events: [], nextCursor: "f:1", hasMore: true, head: 2, withheld: 0 }
        : { feedId: "f", events: [], nextCursor: "f:2", hasMore: false, head: 2, withheld: 0 };
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  const pages: string[] = [];
  for await (const page of client.changePages({ limit: 1 })) pages.push(page.nextCursor);
  assert.deepEqual(pages, ["f:1", "f:2"]);
  assert.deepEqual(cursors, [null, "f:1"]);
});

test("ObjectClient.followChanges: reconnects after an outage and resumes from the last cursor", async () => {
  const cursors: Array<string | null> = [];
  const script: Array<number | "net"> = ["net", 503];
  const fakeFetch = async (url: string, _init?: RequestInit): Promise<Response> => {
    const cursor = new URL(String(url)).searchParams.get("cursor");
    cursors.push(cursor);
    if (cursor === "f:1" && script.length > 0) {
      const fail = script.shift()!;
      if (fail === "net") throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ detail: "down" }), {
        status: fail,
        headers: { "Content-Type": "application/json" },
      });
    }
    const page =
      cursor === null
        ? { feedId: "f", events: [{ eventId: "f:1" }], nextCursor: "f:1", hasMore: true }
        : { feedId: "f", events: [{ eventId: "f:2" }], nextCursor: "f:2", hasMore: false };
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  const ac = new AbortController();
  const ids: string[] = [];
  for await (const page of client.followChanges({
    signal: ac.signal,
    pollIntervalSeconds: 0,
    reconnectBackoffSeconds: 0,
  })) {
    ids.push(page.events[0]!.eventId);
    if (ids.length === 2) ac.abort();
  }
  assert.deepEqual(ids, ["f:1", "f:2"], "no gap and no duplicate across the outage");
  assert.deepEqual(cursors, [null, "f:1", "f:1", "f:1"]);
});

test("ObjectClient.followChanges: gives up after maxReconnects and does not retry a 410", async () => {
  const mk = (status: number, counter: { n: number }) =>
    new ObjectClient({
      baseUrl: "http://localhost:9090",
      bearerToken: "t",
      fetch: (async () => {
        counter.n += 1;
        return new Response(JSON.stringify({ detail: "x" }), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch,
    });
  const down = { n: 0 };
  await assert.rejects(async () => {
    for await (const _p of mk(503, down).followChanges({
      maxReconnects: 2,
      reconnectBackoffSeconds: 0,
    })) {
      /* never yields */
    }
  });
  assert.equal(down.n, 3, "1 attempt + 2 reconnects");
  const gone = { n: 0 };
  await assert.rejects(async () => {
    for await (const _p of mk(410, gone).followChanges({ reconnectBackoffSeconds: 0 })) {
      /* never yields */
    }
  });
  assert.equal(gone.n, 1, "a 410 resync is the caller's decision");
});

test("ObjectClient.deleteWhere: DELETE /v1/objects/{type} with a where body; blank is refused", async () => {
  const { client, calls } = capturingClient(200, { deleted: 3, type: "Doc" });
  const out = await client.deleteWhere("Doc", "status = 'stale'");
  assert.equal(out["deleted"], 3);
  assert.equal(calls[0]!.init.method, "DELETE");
  assert.ok(calls[0]!.url.endsWith("/v1/objects/Doc"), calls[0]!.url);
  assert.deepEqual(JSON.parse(calls[0]!.init.body as string), { where: "status = 'stale'" });
  const blank = capturingClient(200, {});
  await assert.rejects(() => blank.client.deleteWhere("Doc", "  "), TypeError);
  assert.equal(blank.calls.length, 0);
});

test("ObjectClient.changes: sends several types, waitMs and values (#6603)", async () => {
  const seen: string[] = [];
  const fakeFetch = async (url: string, _init?: RequestInit): Promise<Response> => {
    seen.push(String(url));
    return new Response(
      JSON.stringify({ feedId: "f", events: [], nextCursor: "f:3", hasMore: false, head: 3, withheld: 0 }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  await client.changes({
    type: ["Doc", "Account"],
    waitMs: 20000,
    includeValues: true,
    fields: ["name", "status"],
  });
  const params = new URL(seen[0]!).searchParams;
  assert.equal(params.get("type"), "Doc,Account");
  assert.equal(params.get("wait_ms"), "20000");
  assert.equal(params.get("include"), "values");
  assert.equal(params.get("fields"), "name,status");
});

test("ObjectClient.followChanges: long-polls with waitMs once caught up (#6603)", async () => {
  const seen: URLSearchParams[] = [];
  const fakeFetch = async (url: string, _init?: RequestInit): Promise<Response> => {
    const params = new URL(String(url)).searchParams;
    seen.push(params);
    const n = seen.length;
    return new Response(
      JSON.stringify({ feedId: "f", events: [{ eventId: `f:${n}` }], nextCursor: `f:${n}`, hasMore: false }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  const ac = new AbortController();
  const began = Date.now();
  for await (const page of client.followChanges({ signal: ac.signal, waitMs: 15000, pollIntervalSeconds: 60 })) {
    if (page.nextCursor === "f:2") ac.abort();
  }
  assert.ok(Date.now() - began < 5000, "no client-side poll sleep while long-polling");
  assert.equal(seen[0]!.get("wait_ms"), null, "the first read does not wait");
  assert.equal(seen[1]!.get("wait_ms"), "15000");
  assert.equal(seen[1]!.get("cursor"), "f:1");
});

test("ObjectClient.followChanges: paces an empty long-poll that returns early (#6603)", async () => {
  let calls = 0;
  const fakeFetch = async (): Promise<Response> => {
    calls += 1;
    const events = calls === 1 ? [{ eventId: "f:1" }] : [];
    return new Response(JSON.stringify({ feedId: "f", events, nextCursor: "f:1", hasMore: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new ObjectClient({
    baseUrl: "http://localhost:9090",
    bearerToken: "t",
    fetch: fakeFetch as typeof globalThis.fetch,
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 350);
  for await (const _page of client.followChanges({ signal: ac.signal, waitMs: 15000, pollIntervalSeconds: 0.1 })) {
    // drain
  }
  assert.ok(calls <= 6, `an early empty long-poll spun: ${calls} requests in 350ms`);
});
