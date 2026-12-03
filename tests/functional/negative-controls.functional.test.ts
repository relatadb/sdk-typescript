/**
 * Negative controls (#6897): the suite's value checks reject deliberately
 * wrong server responses, so the live tests that use them cannot pass
 * vacuously. These run offline: each wrong wire body goes through the real SDK
 * decode path via the client's public `fetch` option, then the shared check
 * must fail. `expectGap` itself is checked too.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { RelataClient } from "../../src/index.ts";
import { checkEmbeddingFlag, checkHealth, checkReplay, checkTaskComplete, expectGap } from "./_support.ts";

const BASE = "http://relata.invalid";

function client(body: unknown): RelataClient {
  const fetch: typeof globalThis.fetch = async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  return new RelataClient({ baseUrl: BASE, defaultPurpose: "investigation", fetch });
}

describe("TypeScript SDK functional: negative controls (offline)", () => {
  test("SDK-01 checkHealth rejects an unhealthy node", async () => {
    await assert.rejects(async () => checkHealth(await client({ status: "degraded", node_id: "n1" }).health()), assert.AssertionError);
    await assert.rejects(async () => checkHealth(await client({ status: "ok" }).health()), assert.AssertionError);
    checkHealth(await client({ status: "ok", profile: "free", node_id: "n1" }).health());
  });

  test("SDK-04 checkTaskComplete rejects a wrong rows_written", async () => {
    const wrong = await client({ task_id: "t1", status: "complete", rows_written: 20, rows_dropped: 0 }).ingestDocumentStatus("t1");
    assert.throws(() => checkTaskComplete(wrong, 21), assert.AssertionError);
    const failed = await client({ task_id: "t1", status: "failed", rows_written: 21, rows_dropped: 0 }).ingestDocumentStatus("t1");
    assert.throws(() => checkTaskComplete(failed, 21), assert.AssertionError);
    checkTaskComplete(await client({ task_id: "t1", status: "complete", rows_written: 21, rows_dropped: 0 }).ingestDocumentStatus("t1"), 21);
  });

  test("SDK-07 checkReplay rejects a second write", () => {
    const first = { inserted: 2, updated: 0 };
    assert.throws(() => checkReplay(first, { inserted: 2, updated: 0 }), assert.AssertionError);
    assert.throws(() => checkReplay(first, { inserted: 1, updated: 1, idempotent_replay: true }), assert.AssertionError);
    checkReplay(first, { inserted: 2, updated: 0, idempotent_replay: true });
    checkReplay(first, { inserted: 2, updated: 0 }, "true");
  });

  test("SDK-13 checkEmbeddingFlag rejects a missing or wrong flag", async () => {
    const sql = "HYBRID_SEARCH FROM T QUERY 'x' LIMIT 1";
    const none = await client({ data: [{ a: 1 }] }).query(sql);
    assert.throws(() => checkEmbeddingFlag(none.embedding, false), assert.AssertionError);
    const semantic = await client({
      data: [{ a: 1 }], embedding: { mode: "semantic", semantic: true, model: "m:1", reason: null },
    }).query(sql);
    assert.throws(() => checkEmbeddingFlag(semantic.embedding, false), assert.AssertionError);
    const fallback = await client({
      data: [{ a: 1 }], embedding: { mode: "lexical-fallback", semantic: false, model: null, reason: "no endpoint" },
    }).query(sql);
    checkEmbeddingFlag(fallback.embedding, false);
  });

  test("expectGap passes on an assertion failure, fails when the gap is fixed, rethrows other errors", async () => {
    await expectGap("#0", "assertion", async () => assert.equal(1, 2));
    await assert.rejects(expectGap("#0", "fixed", async () => undefined), /fixed\? remove expectGap\(#0\)/);
    await assert.rejects(expectGap("#0", "network", async () => { throw new TypeError("fetch failed"); }), TypeError);
  });
});
