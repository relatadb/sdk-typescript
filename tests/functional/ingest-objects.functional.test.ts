/**
 * Ingest (queued + task polling, synchronous bulk, durability, idempotency) and
 * object CRUD against a live server (#6897): SDK-04, SDK-05, SDK-06, SDK-07, SDK-08.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { ConflictError, IngestClient, ObjectClient, PreconditionFailedError, RelataError } from "../../src/index.ts";
import {
  PURPOSE,
  RUN,
  RecordingFetch,
  SKIP,
  checkReplay,
  checkTaskComplete,
  expectGap,
  mkClient,
  oracle,
  oracleRows,
  rejection,
  typeName,
  waitFor,
} from "./_support.ts";

const rowsFor = (n: number) => Array.from({ length: n }, (_, i) => ({ _pk: `r${String(i).padStart(2, "0")}`, qty: i }));

describe("TypeScript SDK functional: ingest and objects", { skip: SKIP }, () => {
  test("SDK-04 queued ingest + task polling", async () => {
    const c = mkClient();
    const T = typeName("Queued");
    try {
      const objs = rowsFor(21).map((r) => ({ _type: T, ...r }));
      const ack = await c.ingestDocument(objs, PURPOSE);
      assert.ok(ack.taskId, JSON.stringify(ack));
      assert.equal(ack.rowsQueued, 21, JSON.stringify(ack));
      const task = await waitFor(
        () => c.ingestDocumentStatus(ack.taskId),
        (s) => s.status !== "pending" && s.status !== "queued" && s.status !== "running",
        30_000,
      );
      assert.equal(task.taskId, ack.taskId);
      checkTaskComplete(task, 21);
      const got = await oracleRows(`SELECT _pk FROM ${T}`, 21);
      assert.equal(got.length, 21, "oracle row count");
    } finally {
      c.close();
    }
  });

  test("SDK-05 synchronous bulk with durability=sync (envelope route)", async () => {
    const rec = new RecordingFetch();
    const c = mkClient({ fetch: rec.fetch });
    const T = typeName("SyncBulk");
    try {
      const receipt = await IngestClient.fromClient(c).bulk(T, rowsFor(5), {
        idempotencyKey: `fn-sync-${RUN}`, durability: "sync",
      });
      const sent = rec.last("/v1/ingest/bulk");
      assert.ok(sent, "bulk did not use POST /v1/ingest/bulk");
      assert.equal(sent.headers.get("x-relata-durability"), "sync");
      assert.equal(receipt["inserted"], 5, JSON.stringify(receipt));
      assert.equal(receipt["task_id"], undefined, `a synchronous receipt carries no task_id: ${JSON.stringify(receipt)}`);
      assert.ok(["local_wal_sync", "local_wal", "memory"].includes(String(receipt["durability"])), JSON.stringify(receipt));
      assert.equal(receipt["durability"], "local_wal_sync", "persistent node: the write must be WAL-synced");
      // readable at once, no polling
      assert.equal((await oracle(`SELECT _pk FROM ${T}`)).length, 5);
    } finally {
      c.close();
    }
  });

  test("SDK-06 durability=sync on plain bulk (no envelope option)", async (t) => {
    const rec = new RecordingFetch();
    const c = mkClient({ fetch: rec.fetch });
    const T = typeName("PlainSync");
    try {
      await expectGap("#7183", "item 2: durability 'sync' dropped on plain bulk", async () => {
        let receipt: Record<string, unknown>;
        try {
          receipt = await IngestClient.fromClient(c).bulk(T, rowsFor(3), { durability: "sync" });
        } catch (err) {
          // (b) refusing before sending, with a clear client error, is also a pass.
          if (!(err instanceof RelataError)) {
            assert.equal(rec.requests.length, 0, "a client-side refusal must not send the request");
            return;
          }
          throw err;
        }
        const sent = rec.requests.filter((r) => r.path.startsWith("/v1/ingest"));
        const last = sent[sent.length - 1];
        assert.ok(last, "no ingest request sent");
        assert.equal(last.headers.get("x-relata-durability"), "sync", `${last.path} sent without X-Relata-Durability: sync`);
        assert.equal(receipt["task_id"], undefined, `asked for a durable write, got a queued one: ${JSON.stringify(receipt)}`);
        assert.equal((await oracle(`SELECT _pk FROM ${T}`)).length, 3, "rows not readable without polling");
      }, (m) => t.diagnostic(m));
    } finally {
      c.close();
    }
  });

  test("SDK-07 idempotency-key retry", async (t) => {
    const rec = new RecordingFetch();
    const c = mkClient({ fetch: rec.fetch });
    const ingest = IngestClient.fromClient(c);
    const T = typeName("Idem");
    const batch = rowsFor(4);
    const key = `fn-idem-${RUN}`;
    try {
      await t.test("(a) same key, same body -> replay, nothing written twice", async () => {
        const first = await ingest.bulk(T, batch, { idempotencyKey: key, durability: "sync" });
        assert.equal(first["inserted"], 4, JSON.stringify(first));
        const replay = await ingest.bulk(T, batch, { idempotencyKey: key, durability: "sync" });
        const header = rec.last("/v1/ingest/bulk")?.responseHeaders.get("idempotent-replay") ?? null;
        checkReplay(first, replay, header);
        assert.equal((await oracle(`SELECT _pk FROM ${T}`)).length, 4);
      });

      await t.test("(b) same key, different body -> 409 ConflictError", async () => {
        const err = await rejection(ingest.bulk(T, [{ _pk: "r00", qty: 99 }], { idempotencyKey: key, durability: "sync" }));
        assert.ok(err instanceof ConflictError, String(err));
        assert.equal(err.statusCode, 409);
      });

      await t.test("(c) same _pk rows without a key -> upsert, still N rows", async () => {
        await ingest.bulk(T, batch, { onConflict: "upsert", durability: "sync" });
        assert.equal((await oracle(`SELECT _pk FROM ${T}`)).length, 4);
      });

      await t.test("(d) automatic key is reused on the transport retry (502)", async () => {
        const rec2 = new RecordingFetch();
        const c2 = mkClient({ fetch: rec2.fetch, maxRetries: 1, retryBackoffMs: 10 });
        const T2 = typeName("Idem502");
        try {
          rec2.inject({ path: "/v1/ingest/bulk", status: 502, times: 1, body: { status: 502, title: "Bad Gateway" } });
          const out = await IngestClient.fromClient(c2).bulk(T2, rowsFor(2), { onConflict: "upsert", durability: "sync" });
          const sent = rec2.to("/v1/ingest/bulk");
          assert.equal(sent.length, 2, "one injected 502 and one retry");
          const k0 = sent[0]!.headers.get("idempotency-key");
          assert.ok(k0, "no automatic Idempotency-Key on bulk");
          assert.equal(sent[1]!.headers.get("idempotency-key"), k0, "retry used a different Idempotency-Key");
          assert.equal(out["inserted"], 2, JSON.stringify(out));
          assert.equal((await oracle(`SELECT _pk FROM ${T2}`)).length, 2);
        } finally {
          c2.close();
        }
      });
    } finally {
      c.close();
    }
  });

  test("SDK-08 object CRUD + conditional write", async () => {
    const c = mkClient();
    const objects = ObjectClient.fromClient(c);
    const T = typeName("Crud");
    try {
      await objects.upsert(T, "o1", { name: "first", n: 1 });
      const got = await waitFor(() => objects.get(T, "o1"), (o) => o !== null);
      assert.ok(got && got["name"] === "first" && got["n"] === 1, JSON.stringify(got));
      const v1 = Number(got["_version"] ?? got["version"]);
      assert.ok(v1 > 0, `get returned no version: ${JSON.stringify(got)}`);
      assert.deepEqual(await oracle(`SELECT name, n FROM ${T} WHERE _pk = 'o1'`), [{ name: "first", n: 1 }]);

      await objects.upsert(T, "o1", { name: "second", n: 2 }, { expectedVersion: v1 });
      const got2 = await waitFor(() => objects.get(T, "o1"), (o) => o?.["name"] === "second");
      assert.ok(got2 && got2["n"] === 2, JSON.stringify(got2));
      assert.deepEqual(await oracle(`SELECT name, n FROM ${T} WHERE _pk = 'o1'`), [{ name: "second", n: 2 }]);

      const err = await rejection(objects.upsert(T, "o1", { name: "stale", n: 3 }, { expectedVersion: v1 }));
      assert.ok(err instanceof PreconditionFailedError, String(err));
      assert.equal(err.statusCode, 412);
      assert.ok(err.currentVersion !== null && err.currentVersion !== v1, `currentVersion ${err.currentVersion}`);
      assert.deepEqual(await oracle(`SELECT name FROM ${T} WHERE _pk = 'o1'`), [{ name: "second" }], "a refused write changed the row");

      await objects.delete(T, "o1");
      assert.equal(await waitFor(() => objects.get(T, "o1"), (o) => o === null), null);
      const left = await waitFor(() => oracle(`SELECT _pk FROM ${T}`), (r) => r.length === 0);
      assert.equal(left.length, 0, "oracle still sees the deleted object");
    } finally {
      c.close();
    }
  });
});
