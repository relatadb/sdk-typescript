/**
 * SQL with PURPOSE / AS OF, pagination, full-text and hybrid search against a
 * live server (#6897): SDK-09, SDK-10, SDK-11, SDK-12, SDK-13, SDK-14.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import { IngestClient, PurposeError, RelataClient, VectorClient } from "../../src/index.ts";
import type { Logger, QueryResult } from "../../src/index.ts";
import {
  EMBEDDER,
  PURPOSE,
  RUN,
  RecordingFetch,
  SKIP,
  checkEmbeddingFlag,
  expectGap,
  mkClient,
  oracle,
  oracleRows,
  server,
  sleep,
  typeName,
  waitFor,
} from "./_support.ts";

const TOKEN = `tok${RUN}`;

/** Whole-second UTC timestamp, the form `AS OF SYSTEM TIME` takes. */
const wholeSecond = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

describe("TypeScript SDK functional: query and search", { skip: SKIP }, () => {
  const T = typeName("Docs");
  let c: RelataClient;

  before(async () => {
    c = mkClient();
    await IngestClient.fromClient(c).bulk(
      T,
      [
        { _pk: "d1", name: "Amy", big: "9007199254740993", note: null, content: `graviton ${TOKEN} nebula collapse observed` },
        { _pk: "d2", name: "Zed", big: "12345678901234567890", note: "x", content: "graviton pulsar accretion disk spin rate" },
        { _pk: "d3", name: "Bob", big: "1", note: null, content: "the chef simmered a rich tomato sauce" },
      ],
      { onConflict: "upsert", durability: "sync" },
    );
    await oracleRows(`SELECT _pk FROM ${T}`, 3);
  });
  after(() => c?.close());

  test("SDK-09 query with purpose", async (t) => {
    const sql = `SELECT _pk, name, big, note FROM ${T} ORDER BY _pk`;
    // (a) rows equal the oracle exactly: big integers stay strings, nulls stay null
    const r = await c.query(sql, { purpose: `sdk-func-${RUN}` });
    assert.deepEqual(r.rows, await oracle(sql));
    assert.equal(r.rows[0]?.["big"], "9007199254740993");
    assert.equal(r.rows[0]?.["note"], null);

    // (b) a per-call purpose overrides the client default, on the wire
    const rec = new RecordingFetch();
    const c2 = mkClient({ fetch: rec.fetch, defaultPurpose: PURPOSE });
    try {
      await c2.query(sql, { purpose: `sdk-func-${RUN}` });
      const body = JSON.parse(rec.last("/v1/query")?.body ?? "{}") as Record<string, unknown>;
      assert.equal(body["purpose"], `sdk-func-${RUN}`);
    } finally {
      c2.close();
    }

    // (c) informational until #7179 item 3 settles the policy: no purpose at all
    const rec3 = new RecordingFetch();
    const { url, key } = server();
    const bare = new RelataClient({ baseUrl: url, bearerToken: key, fetch: rec3.fetch });
    try {
      await bare.query(sql);
      t.diagnostic("SDK-09c: a query with no purpose was sent and answered");
    } catch (err) {
      t.diagnostic(
        `SDK-09c: no purpose -> ${err instanceof PurposeError ? "PurposeError" : String(err)}; ` +
          `requests sent: ${rec3.requests.length} (client-side refusal when 0)`,
      );
    } finally {
      bare.close();
    }
  });

  test("SDK-10 AS OF SYSTEM TIME reads the past version", async () => {
    const TT = typeName("AsOf");
    const ingest = IngestClient.fromClient(c);
    await ingest.bulk(TT, [{ _pk: "x", v: 1 }], { onConflict: "upsert", durability: "sync" });
    await oracleRows(`SELECT v FROM ${TT} WHERE _pk = 'x'`, 1);
    await sleep(1200); // whole seconds: t must lie after the first write's second
    const at = wholeSecond(Date.now());
    await sleep(1200);
    await ingest.bulk(TT, [{ _pk: "x", v: 2 }], { onConflict: "upsert", durability: "sync" });

    const nowSql = `SELECT v FROM ${TT} WHERE _pk = 'x'`;
    const now = await waitFor(() => c.query(nowSql), (r) => r.rows[0]?.["v"] === 2);
    assert.deepEqual(now.rows, await oracle(nowSql));
    assert.deepEqual(now.rows, [{ v: 2 }]);

    const pastSql = `SELECT v FROM ${TT} AS OF SYSTEM TIME '${at}' WHERE _pk = 'x'`;
    const past = await c.query(pastSql);
    assert.deepEqual(past.rows, await oracle(pastSql), "SDK rows differ from the oracle");
    // a wrong v that matches the oracle is a server finding (bitemporal tickets), not an SDK failure
    assert.deepEqual(past.rows, [{ v: 1 }], `AS OF ${at} (server finding if the oracle agrees)`);
  });

  test("SDK-11 pagination and cursors", async () => {
    const TP = typeName("Pages");
    await IngestClient.fromClient(c).bulk(
      TP,
      Array.from({ length: 25 }, (_, i) => ({ _pk: `p${String(i).padStart(2, "0")}`, i })),
      { onConflict: "upsert", durability: "sync" },
    );
    await oracleRows(`SELECT _pk FROM ${TP}`, 25);
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    let last: QueryResult | undefined;
    do {
      const sql = `SELECT _pk FROM ${TP} ORDER BY _pk LIMIT 10${cursor ? ` AFTER '${cursor}'` : ""}`;
      last = await c.query(sql);
      pages += 1;
      seen.push(...last.rows.map((r) => String(r["_pk"])));
      cursor = last.nextCursor;
    } while (cursor && pages < 6);
    assert.equal(pages, 3, `pages: ${pages}`);
    assert.equal(seen.length, 25);
    assert.equal(new Set(seen).size, 25, "a page repeated a row");
    assert.equal(last.nextCursor ?? null, null, "last page still has a cursor");
    assert.equal(last.truncated ?? false, false);

    // links: list_links with a cursor
    const hub = `hub-${TP}`;
    const targets = [0, 1, 2].map((i) => `t${i}-${TP}`);
    for (const target of targets) {
      await c.createLink({ linkName: `follows${RUN}`, sourceId: hub, sourceType: TP, targetId: target, targetType: TP });
    }
    const got: string[] = [];
    let lc: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await c.listLinks({ linkName: `follows${RUN}`, sourceId: hub, limit: 1, ...(lc ? { cursor: lc } : {}) });
      assert.ok(Array.isArray(page.links) && page.links.length <= 1, JSON.stringify(page));
      got.push(...page.links.map((l) => String(l["target_id"])));
      lc = page.next_cursor;
      if (!lc) break;
    }
    assert.deepEqual([...got].sort(), targets);
    assert.equal(new Set(got).size, got.length, `a link page repeated: ${got.join(",")}`);
  });

  test("SDK-12 full-text search", async () => {
    const res = await waitFor(() => c.search({ query: TOKEN, type: T, limit: 5 }), (r) => r.hits.length > 0, 30_000);
    assert.ok(res.hits.length > 0, "BM25 search found nothing within 30 s");
    assert.equal(res.hits[0]?.id, "d1", JSON.stringify(res.hits.map((h) => h.id)));
  });

  test("SDK-13 hybrid search with no embedder reports embedding.mode", async (t) => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug: () => undefined, info: () => undefined, error: () => undefined,
      warn: (m) => { warnings.push(m); },
    };
    const lc = mkClient({ logger });
    const sql = `HYBRID_SEARCH FROM ${T} QUERY '${TOKEN}' LIMIT 5`;
    try {
      const r = await waitFor(() => lc.query(sql), (x) => x.rows.length > 0, 30_000);
      assert.ok(JSON.stringify(r.rows).includes(TOKEN) || JSON.stringify(r.rows).includes("d1"), JSON.stringify(r.rows));
      checkEmbeddingFlag(r.embedding);
      if (!EMBEDDER) assert.ok(warnings.some((w) => w.includes("lexical")), "no lexical-fallback warning through the logger");
    } finally {
      lc.close();
    }

    await t.test("SDK-13 typed VectorClient.hybridSearch leg (#7183)", async (st) => {
      await expectGap("#7183", "item 6: hybridSearch returns rows only and drops the embedding flag", async () => {
        const rows = await VectorClient.fromClient(c).hybridSearch(T, { queryText: TOKEN, k: 5 });
        assert.ok(rows.length > 0, "hybridSearch returned no rows");
        checkEmbeddingFlag((rows as unknown as { embedding?: never }).embedding);
      }, (m) => st.diagnostic(m));
    });

    await t.test("SDK-13 search() reports the mode (#7183)", async (st) => {
      await expectGap("#7183", "item 6: search() does not report the embedding mode", async () => {
        const res = await c.search({ query: TOKEN, type: T, limit: 5 });
        checkEmbeddingFlag((res as unknown as { embedding?: never }).embedding);
      }, (m) => st.diagnostic(m));
    });

    await t.test("SDK-13 warning without a configured logger (#7183)", { skip: EMBEDDER ? "embedder configured: no fallback to warn about" : false }, async (st) => {
      await expectGap("#7183", "item 6: the lexical-fallback warning fires only when a logger is set", async () => {
        const seen: string[] = [];
        const orig = { warn: console.warn, log: console.log, error: console.error };
        const spy = (...a: unknown[]) => { seen.push(a.map(String).join(" ")); };
        console.warn = spy; console.log = spy; console.error = spy;
        try {
          await c.query(sql);
        } finally {
          console.warn = orig.warn; console.log = orig.log; console.error = orig.error;
        }
        assert.ok(seen.some((s) => s.includes("lexical")), "no warning without a logger");
      }, (m) => st.diagnostic(m));
    });
  });

  test("SDK-14 search with a caller-supplied query vector", async (t) => {
    const rec = new RecordingFetch();
    const vc = mkClient({ fetch: rec.fetch });
    const vector = [0.12, -0.3, 0.5, 0.01, 0.9, -0.44, 0.27, 0.6];
    const sql = `HYBRID_SEARCH FROM ${T} QUERY '${TOKEN}' LIMIT 5`;
    try {
      const r = await vc.query(sql, { queryVector: vector });
      const body = JSON.parse(rec.last("/v1/query")?.body ?? "{}") as Record<string, unknown>;
      assert.deepEqual(body["query_vector"], vector, "query_vector not on the wire");
      assert.equal(r.embedding?.mode, "caller-vector", JSON.stringify(r.embedding));

      await t.test("SDK-14 queryWithParams carries queryVector (#7183)", async (st) => {
        await expectGap("#7183", "item 4: queryWithParams ignores queryVector", async () => {
          try {
            await vc.queryWithParams(`HYBRID_SEARCH FROM ${T} QUERY $1 LIMIT 5`, [TOKEN], { queryVector: vector });
          } catch {
            // the server's answer is not the point; the request body is
          }
          const sent = JSON.parse(rec.last("/v1/query")?.body ?? "{}") as Record<string, unknown>;
          assert.deepEqual(sent["query_vector"], vector, "queryWithParams sent no query_vector");
        }, (m) => st.diagnostic(m));
      });
    } finally {
      vc.close();
    }
  });
});
