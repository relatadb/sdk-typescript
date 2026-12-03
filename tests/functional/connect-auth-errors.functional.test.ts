/**
 * Connect, authentication, typed error mapping and retry behaviour against a
 * live server (#6897): SDK-01, SDK-02, SDK-03, SDK-20.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  AuthError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  IngestClient,
  NotFoundError,
  ObjectClient,
  PreconditionFailedError,
  QuotaError,
  RateLimitedError,
  RelataClient,
  RelataError,
  ServerError,
} from "../../src/index.ts";
import {
  PURPOSE,
  RATE_LIMITED_KEY,
  RATE_LIMITED_URL,
  RUN,
  RecordingFetch,
  type Recorded,
  SKIP,
  checkHealth,
  mkClient,
  raw,
  rejection,
  server,
  sleep,
  typeName,
  waitFor,
} from "./_support.ts";

/** The typed error kept the server's status, problem `type` and `X-Request-ID` (SDK-03). */
function checkPreserved(err: RelataError, rec: Recorded | undefined, status: number): void {
  assert.equal(err.statusCode, status, `status: ${err.message}`);
  assert.ok(rec, "the failing request was not recorded");
  assert.equal(rec.status, status);
  const rid = rec.responseHeaders.get("x-request-id");
  if (rid !== null) assert.equal(err.requestId, rid, "X-Request-ID not preserved");
  const ct = rec.responseHeaders.get("content-type") ?? "";
  if (ct.includes("problem+json") && rec.responseBody) {
    const problem = JSON.parse(rec.responseBody) as Record<string, unknown>;
    if (typeof problem["type"] === "string") assert.equal(err.typeUrl, problem["type"], "problem `type` not preserved");
    if (typeof problem["detail"] === "string") {
      assert.ok(err.message.includes(problem["detail"]) || err.serverMessage.includes(problem["detail"]), "problem `detail` lost");
    }
  }
}

// One rate-limit probe shared by SDK-03 (429 row) and SDK-20a.
let probe: Promise<{ err: RelataError; calls: number; requests: number } | undefined> | undefined;
function rateLimited(): Promise<{ err: RelataError; calls: number; requests: number } | undefined> {
  probe ??= (async () => {
    const { url, key } = server();
    const rec = new RecordingFetch();
    // maxRetries on: a 429 must still not be retried automatically (only 502/503/504 are).
    const c = new RelataClient({
      baseUrl: RATE_LIMITED_URL ?? url, bearerToken: RATE_LIMITED_KEY ?? key, defaultPurpose: PURPOSE,
      maxRetries: 2, retryBackoffMs: 10, fetch: rec.fetch,
    });
    let calls = 0;
    try {
      for (let i = 0; i < 400; i++) {
        calls += 1;
        try {
          await c.typeDetail(`FnRateLimitProbe${RUN}`);
        } catch (err) {
          if (err instanceof RelataError && err.statusCode === 429) {
            return { err, calls, requests: rec.requests.length };
          }
          if (!(err instanceof NotFoundError)) throw err;
        }
      }
      return undefined;
    } finally {
      c.close();
    }
  })();
  return probe;
}
const NO_429 =
  "server never answered 429 in 400 requests; point RELATA_FUNCTIONAL_RATE_LIMITED_URL at a " +
  "server with RELATA_RATE_LIMIT_RPS=1 and RELATA_RATE_LIMIT_BURST=1";

describe("TypeScript SDK functional: connect, auth, errors, retries", { skip: SKIP }, () => {
  test("SDK-01 connect, health, version", async () => {
    const c = mkClient();
    try {
      checkHealth(await c.health());
      const ready = await c.ready();
      assert.equal(ready.isReady, true, JSON.stringify(ready));
      const v = await c.version();
      const wire = await raw("GET", "/version");
      assert.equal(wire.status, 200);
      assert.ok(v.version, "version() returned no version");
      assert.equal(v.version, wire.json?.["version"], "SDK version differs from raw GET /version");
    } finally {
      c.close();
    }
  });

  test("SDK-02 authentication failure 401/403 with RFC 9457 body", async () => {
    // (a) at most 3 bad attempts in total: the server locks an IP out after 5.
    const badKey = `fn-bad-key-${RUN}`;
    const bad = mkClient({ bearerToken: badKey });
    const e1 = await rejection(bad.query("SELECT 1"));
    bad.close();
    assert.ok(e1 instanceof AuthError, `wrong key: ${String(e1)}`);
    assert.equal(e1.statusCode, 401);
    assert.ok(e1.typeUrl, "401 carries the problem `type`");
    // (c) the key is never echoed back
    assert.ok(!e1.message.includes(badKey) && !e1.serverMessage.includes(badKey), "error echoes the key");

    const { url } = server();
    const anon = new RelataClient({ baseUrl: url, defaultPurpose: PURPOSE });
    const e2 = await rejection(anon.query("SELECT 1"));
    anon.close();
    assert.ok(e2 instanceof AuthError, `no key: ${String(e2)}`);
    assert.equal(e2.statusCode, 401);

    const wire = await raw("POST", "/v1/query", { key: badKey, body: { purpose: PURPOSE, sql: "SELECT 1" } });
    assert.equal(wire.status, 401);
    assert.match(wire.headers.get("content-type") ?? "", /application\/problem\+json/);
    assert.ok(wire.json?.["type"] && wire.json["title"], wire.text);
    assert.equal(wire.json["status"], 401);
    assert.equal(e1.typeUrl, wire.json["type"], "SDK error type differs from the problem body");

    // (b) the data key on a schema-changing route
    const c = mkClient();
    const e3 = await rejection(c.createSchemaBranch(`fnforbid${RUN}`, "main"));
    c.close();
    assert.ok(e3 instanceof ForbiddenError, `data key on createSchemaBranch: ${String(e3)}`);
    assert.equal(e3.statusCode, 403);
    assert.ok(!e3.message.includes(server().key), "403 error echoes the key");
  });

  test("SDK-03 error mapping: one typed error per status", async (t) => {
    const rec = new RecordingFetch();
    const c = mkClient({ fetch: rec.fetch });
    const ingest = IngestClient.fromClient(c);
    const objects = ObjectClient.fromClient(c);
    const T = typeName("ErrMap");
    try {
      await t.test("400 malformed SQL -> BadRequestError", async () => {
        const err = await rejection(c.query(`SELEC _pk FROMM ${T}`));
        assert.ok(err instanceof BadRequestError, String(err));
        checkPreserved(err, rec.last("/v1/query"), 400);
      });

      await t.test("404 missing resource -> NotFoundError", async () => {
        const err = await rejection(c.typeDetail(`FnNoSuchType${RUN}`));
        assert.ok(err instanceof NotFoundError, String(err));
        checkPreserved(err, rec.last(), 404);
        // ObjectClient.get maps a 404 to `null` by contract; the server's 404 is checked raw.
        assert.equal(await objects.get(T, "no-such-id"), null);
        const wire = await raw("GET", `/v1/objects/${T}/no-such-id`);
        assert.equal(wire.status, 404, wire.text);
      });

      await t.test("409 idempotency key reused with another body -> ConflictError", async () => {
        const key = `fn-conflict-${RUN}`;
        await ingest.bulk(T, [{ _pk: "a", qty: 1 }], { idempotencyKey: key, durability: "sync" });
        const err = await rejection(ingest.bulk(T, [{ _pk: "a", qty: 99 }], { idempotencyKey: key, durability: "sync" }));
        assert.ok(err instanceof ConflictError, String(err));
        checkPreserved(err, rec.last("/v1/ingest/bulk"), 409);
      });

      await t.test("412 stale expectedVersion -> PreconditionFailedError", async () => {
        await objects.upsert(T, "v1", { n: 1 });
        const got = await waitFor(() => objects.get(T, "v1"), (o) => o !== null);
        assert.ok(got, "object never became readable");
        const version = Number(got["_version"] ?? got["version"]);
        assert.ok(version > 0, `no version on ${JSON.stringify(got)}`);
        await objects.upsert(T, "v1", { n: 2 }, { expectedVersion: version });
        const err = await rejection(objects.upsert(T, "v1", { n: 3 }, { expectedVersion: version }));
        assert.ok(err instanceof PreconditionFailedError, String(err));
        assert.equal(err.statusCode, 412);
        assert.ok(err.currentVersion !== null && err.currentVersion > version, `currentVersion ${err.currentVersion}`);
      });

      await t.test("429 throttled node -> RateLimitedError (a QuotaError)", async (st) => {
        const got = await rateLimited();
        if (!got) return st.skip(NO_429);
        assert.ok(got.err instanceof RateLimitedError, String(got.err));
        assert.ok(got.err instanceof QuotaError, "RateLimitedError must be catchable as QuotaError");
        assert.equal(got.err.statusCode, 429);
      });

      await t.test("5xx (injected 500) -> ServerError", async () => {
        rec.inject({
          path: "/v1/query", status: 500, times: 1,
          headers: { "x-request-id": `fn-req-${RUN}` },
          body: { type: "https://relatadb.dev/errors/internal", title: "Internal Server Error", status: 500, detail: `fn injected ${RUN}` },
        });
        const err = await rejection(c.query(`SELECT _pk FROM ${T}`));
        assert.ok(err instanceof ServerError, String(err));
        checkPreserved(err, rec.last("/v1/query"), 500);
        assert.equal(err.requestId, `fn-req-${RUN}`);
      });
    } finally {
      c.close();
    }
  });

  test("SDK-20 rate-limit and 503 retry behaviour", async (t) => {
    await t.test("(a) 429 is typed, carries Retry-After, and is not retried", async (st) => {
      const got = await rateLimited();
      if (!got) return st.skip(NO_429);
      assert.ok(got.err instanceof RateLimitedError, String(got.err));
      assert.ok(got.err.retryAfterSeconds !== undefined && got.err.retryAfterSeconds > 0, `retryAfter ${got.err.retryAfterSeconds}`);
      assert.equal(got.requests, got.calls, "a 429 was retried automatically (one request per call expected)");
      await sleep(Math.min(got.err.retryAfterSeconds ?? 1, 10) * 1000 + 200);
    });

    await t.test("(b) maintenance-pause 503 is waited out with default retry settings", async () => {
      const rec = new RecordingFetch();
      const c = mkClient({ fetch: rec.fetch }); // default maxRetries (0) and pause budget
      const T = typeName("Pause");
      try {
        await IngestClient.fromClient(c).bulk(T, [{ _pk: "p1", n: 1 }], { onConflict: "upsert", durability: "sync" });
        rec.inject({
          path: "/v1/query", status: 503, times: 2, headers: { "retry-after": "1" },
          body: { type: "about:blank", title: "Service Unavailable", status: 503, pause_reason: "rollover_begin", retryable: true },
        });
        const r = await c.query(`SELECT _pk FROM ${T}`);
        assert.deepEqual(r.rows, [{ _pk: "p1" }]);
        const attempts = rec.to("/v1/query");
        assert.equal(attempts.length, 3, "two paused attempts then one real one");
        for (let i = 1; i < attempts.length; i++) {
          assert.ok(attempts[i]!.at - attempts[i - 1]!.at >= 950, "a pause retry did not wait Retry-After");
        }
      } finally {
        c.close();
      }
    });

    await t.test("(c) a Relata 503 on a keyed bulk is surfaced, not re-sent", async () => {
      const rec = new RecordingFetch();
      const c = mkClient({ fetch: rec.fetch, maxRetries: 2, retryBackoffMs: 10 });
      try {
        rec.inject({
          path: "/v1/ingest/bulk", status: 503, times: 1,
          body: { type: "about:blank", title: "Service Unavailable", status: 503, retryable: true },
        });
        const err = await rejection(
          IngestClient.fromClient(c).bulk(typeName("Keyed503"), [{ _pk: "k1" }], { idempotencyKey: `fn-503-${RUN}` }),
        );
        assert.equal((err as RelataError).statusCode, 503, String(err));
        assert.equal(rec.to("/v1/ingest/bulk").length, 1, "keyed bulk 503 was re-sent");
      } finally {
        c.close();
      }
    });
    // (d) a 502 retried with the same Idempotency-Key is checked in SDK-07 (d).
  });
});
