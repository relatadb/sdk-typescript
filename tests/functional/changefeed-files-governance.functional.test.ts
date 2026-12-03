/**
 * Change feed, files, GDPR erase and schema branches against a live server
 * (#6897): SDK-18, SDK-19, SDK-21, SDK-22.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import {
  FilesClient,
  ForbiddenError,
  GovernanceClient,
  IngestClient,
  NotFoundError,
  ObjectClient,
  RelataError,
} from "../../src/index.ts";
import {
  NO_SCHEMA_ADMIN,
  RUN,
  SCHEMA_ADMIN_KEY,
  SKIP,
  mkClient,
  mkSchemaAdmin,
  oracle,
  oracleRows,
  rejection,
  typeName,
  waitFor,
} from "./_support.ts";

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const RUNNING = new Set(["pending", "queued", "running", "in_progress", "started"]);

describe("TypeScript SDK functional: change feed, files, governance", { skip: SKIP }, () => {
  test("SDK-18 change feed", async (t) => {
    const c = mkClient();
    const objects = ObjectClient.fromClient(c);
    const T = typeName("Feed");
    try {
      let c0: string;
      try {
        c0 = (await objects.changes({ start: "latest", type: T, limit: 100 })).nextCursor;
      } catch (err) {
        if (err instanceof RelataError && [404, 501, 503].includes(err.statusCode)) {
          return t.skip(`change feed not enabled on this server (RELATA_CHANGE_FEED_ENABLE): ${err.message}`);
        }
        throw err;
      }
      assert.ok(c0, "changes(start=latest) returned no cursor");

      for (const id of ["o0", "o1", "o2"]) await objects.upsert(T, id, { v: 0 });
      await oracleRows(`SELECT _pk FROM ${T}`, 3);
      await objects.upsert(T, "o1", { v: 1 });
      await waitFor(() => objects.get(T, "o1"), (o) => o?.["v"] === 1);
      await objects.delete(T, "o2");

      const page = await waitFor(
        () => objects.changes({ cursor: c0, type: T, limit: 100 }),
        (p) => p.events.length >= 5,
      );
      const ev = page.events;
      assert.equal(ev.length, 5, JSON.stringify(ev.map((e) => `${e.kind}:${e.id}`)));
      assert.deepEqual(ev.map((e) => e.kind).sort(), ["create", "create", "create", "delete", "update"]);
      assert.ok(ev.every((e) => e.type === T), "an event of another type leaked through the filter");
      for (let i = 1; i < ev.length; i++) assert.ok(ev[i]!.seq > ev[i - 1]!.seq, "seq not increasing");
      assert.equal(new Set(ev.map((e) => e.eventId)).size, 5, "duplicate eventId");
      assert.ok(ev.every((e) => e.values === undefined), "events carry field values without includeValues");

      const resumed = await objects.changes({ cursor: page.nextCursor, type: T, limit: 100 });
      const seen = new Set(ev.map((e) => e.eventId));
      assert.ok(resumed.events.every((e) => !seen.has(e.eventId)), "resuming repeated an event");

      const err = await rejection(objects.changes({ cursor: `forged-${RUN}`, type: T }));
      assert.ok(err instanceof RelataError, String(err));
      assert.equal(err.statusCode, 410, `forged cursor: ${err.message}`);
    } finally {
      c.close();
    }
  });

  test("SDK-19 files", async () => {
    const c = mkClient();
    const files = FilesClient.fromClient(c);
    const prefix = `functional/${RUN}/`;
    const small = `${prefix}small.bin`;
    const big = `${prefix}big.bin`;
    try {
      const one = randomBytes(1024);
      const meta = await files.put(small, one);
      assert.equal(meta.size, 1024, JSON.stringify(meta));
      assert.equal((await files.head(small))?.size, 1024);
      assert.equal(sha256((await files.get(small)).data), sha256(one));

      const twelve = randomBytes(12 * 1024 * 1024);
      const up = await files.upload(big, twelve);
      assert.equal(up.size, twelve.byteLength, JSON.stringify(up));
      assert.equal(sha256((await files.get(big)).data), sha256(twelve), "uploaded bytes differ");

      const listed = JSON.stringify(await files.list({ prefix }));
      assert.ok(listed.includes(small) && listed.includes(big), listed.slice(0, 500));

      await files.delete(small);
      await files.delete(big);
      assert.equal(await files.head(small), null);
      assert.equal(await files.head(big), null);
    } finally {
      c.close();
    }
  });

  test("SDK-21 GDPR erase", async (t) => {
    const c = mkClient();
    const gov = GovernanceClient.fromClient(c);
    const T = typeName("Person");
    const subject = `gdpr-${RUN}@x.io`;
    const subject2 = `gdpr-sql-${RUN}@x.io`;
    try {
      await IngestClient.fromClient(c).bulk(
        T,
        [{ _pk: "s1", id: "s1", email: subject }, { _pk: "s2", id: "s2", email: subject2 }],
        { onConflict: "upsert", durability: "sync" },
      );
      await oracleRows(`SELECT _pk FROM ${T}`, 2);

      const er = await gov.erase(subject, { reason: `sdk functional ${RUN}` });
      const op = er["operation_id"];
      assert.ok(typeof op === "string" && op, `erase returned no operation_id: ${JSON.stringify(er)}`);
      const st = await waitFor(() => gov.deletionStatus(op), (s) => !RUNNING.has(String(s["status"] ?? s["state"])), 30_000);
      assert.equal(st["operation_id"], op, JSON.stringify(st));
      assert.ok(!RUNNING.has(String(st["status"] ?? st["state"])), `deletion not terminal: ${JSON.stringify(st)}`);
      const left = await waitFor(() => oracle(`SELECT _pk FROM ${T} WHERE email = '${subject}'`), (r) => r.length === 0);
      assert.equal(left.length, 0, "the erased subject is still readable");

      if (typeof er["receipt_signature"] === "string" || typeof er["receipt"] === "object") {
        const receipt = (typeof er["receipt"] === "object" && er["receipt"] !== null ? er["receipt"] : er) as Record<string, unknown>;
        const vr = await gov.verifyReceipt(receipt);
        assert.equal(vr["verified"], true, JSON.stringify(vr));
      } else {
        t.diagnostic("SDK-21: no signed receipt issued (no KMS); checking a forged receipt is refused instead");
        const vr = await gov.verifyReceipt({ receipt_id: "forged", subject, erased_at: 1, rows_shredded: 1, receipt_signature: "00" });
        assert.equal(vr["verified"], false, JSON.stringify(vr));
      }

      // SQL variant: ERASE SUBJECT ... CERTIFY through eraseSubject
      const sqlEr = await c.eraseSubject(subject2, `sdk functional sql ${RUN}`);
      assert.ok(Object.keys(sqlEr).length > 0, "eraseSubject returned nothing");
      const left2 = await waitFor(() => oracle(`SELECT _pk FROM ${T} WHERE email = '${subject2}'`), (r) => r.length === 0);
      assert.equal(left2.length, 0, "the SQL-erased subject is still readable");
    } finally {
      c.close();
    }
  });

  test("SDK-22 schema branch create/delete", { skip: SCHEMA_ADMIN_KEY ? false : NO_SCHEMA_ADMIN }, async () => {
    const admin = mkSchemaAdmin();
    assert.ok(admin);
    const branch = `b${RUN}`;
    try {
      assert.ok(await admin.createSchemaBranch(branch, "main"));
      assert.ok(await admin.deleteSchemaBranch(branch));
      const again = await rejection(admin.deleteSchemaBranch(branch));
      assert.ok(again instanceof NotFoundError, `second delete: ${String(again)}`);

      const c = mkClient();
      const forbidden = await rejection(c.createSchemaBranch(`${branch}x`, "main"));
      c.close();
      assert.ok(forbidden instanceof ForbiddenError, `data key: ${String(forbidden)}`);
    } finally {
      admin.close();
    }
  });
});
