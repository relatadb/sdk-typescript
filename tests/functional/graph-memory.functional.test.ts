/**
 * Graph links and PATHS_BETWEEN, purpose propagation on GraphQL and graph
 * helpers, and agent memory against a live server (#6897): SDK-15, SDK-16, SDK-17.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { Memory } from "../../src/index.ts";
import {
  EMBEDDER,
  NO_SCHEMA_ADMIN,
  PURPOSE,
  RUN,
  RecordingFetch,
  SKIP,
  expectGap,
  mkClient,
  mkSchemaAdmin,
  oracle,
  server,
  typeName,
  waitFor,
} from "./_support.ts";

/** The purpose a recorded request carried: `x-relata-purpose`, a `purpose` query param, or the JSON body's. */
function purposeOf(r: { headers: Headers; search: string; body: string | undefined } | undefined): string | undefined {
  if (!r) return undefined;
  const header = r.headers.get("x-relata-purpose");
  if (header) return header;
  const param = new URLSearchParams(r.search).get("purpose");
  if (param) return param;
  try {
    const p = (JSON.parse(r.body ?? "{}") as Record<string, unknown>)["purpose"];
    return typeof p === "string" ? p : undefined;
  } catch {
    return undefined;
  }
}

describe("TypeScript SDK functional: graph and memory", { skip: SKIP }, () => {
  test("SDK-15 graph links and PATHS_BETWEEN", async (t) => {
    const T = typeName("Graph");
    const link = `knows${RUN}`;
    const [a, b, cc] = ["pa", "pb", "pc"].map((n) => `${n}-${T}`) as [string, string, string];
    const c = mkClient();
    const admin = mkSchemaAdmin();
    try {
      if (admin) {
        const reg = await admin.registerEdgeType(T, T, link);
        assert.ok(reg, "registerEdgeType returned nothing");
      } else {
        t.diagnostic(`SDK-15: edge type not registered (${NO_SCHEMA_ADMIN})`);
      }
      const created = await c.createLink({ linkName: link, sourceId: a, sourceType: T, targetId: b, targetType: T });
      assert.equal(created["status"], "created", JSON.stringify(created));
      await c.createLinks([{ linkName: link, sourceId: b, sourceType: T, targetId: cc, targetType: T }]);

      const listed = await waitFor(() => c.listLinks({ linkName: link }), (p) => p.links.length >= 2);
      const pairs = listed.links.map((l) => `${String(l["source_id"])}>${String(l["target_id"])}`).sort();
      assert.deepEqual(pairs, [`${a}>${b}`, `${b}>${cc}`]);

      const sql = `SELECT * FROM PATHS_BETWEEN('${a}', '${cc}', MAX_HOPS => 4)`;
      const through = (rows: unknown[]) => JSON.stringify(rows).includes(b);
      const paths = await waitFor(() => c.query(sql), (r) => through(r.rows), 20_000);
      assert.ok(paths.rows.length >= 1 && through(paths.rows), `no path through ${b}: ${JSON.stringify(paths.rows)}`);
      assert.deepEqual(paths.rows, await oracle(sql), "SDK path rows differ from the oracle");

      await c.deleteLink({ linkName: link, sourceId: b, targetId: cc });
      const gone = await waitFor(() => c.query(sql), (r) => !through(r.rows), 20_000);
      assert.ok(!through(gone.rows), `path still present after deleteLink: ${JSON.stringify(gone.rows)}`);
      assert.deepEqual(gone.rows, await oracle(sql), "SDK and oracle disagree after deleteLink");
    } finally {
      c.close();
      admin?.close();
    }
  });

  test("SDK-16 purpose propagation on GraphQL and graph helpers", async (t) => {
    const purpose = `sdk-gql-${RUN}`;
    const rec = new RecordingFetch();
    const c = mkClient({ fetch: rec.fetch, defaultPurpose: purpose });
    try {
      await t.test("(a) graphql() sends the client's purpose (#7183)", async (st) => {
        await expectGap("#7183", "item 1: graphql() sends no x-relata-purpose", async () => {
          try {
            await c.graphql("{ __schema { queryType { name } } }");
          } catch {
            // the answer is not the point; the request header is
          }
          const sent = rec.last("/v1/graphql");
          assert.ok(sent, "graphql sent nothing");
          assert.equal(sent.headers.get("x-relata-purpose"), purpose, "x-relata-purpose header missing");
        }, (m) => st.diagnostic(m));
      });

      await t.test("(b) graph helpers carry the client's default purpose (#7183)", async (st) => {
        await expectGap("#7183", "item 3: graph helpers fall back to analytics / no purpose", async () => {
          try {
            await c.graphShortestPath(`pa-${RUN}`, `pc-${RUN}`, { maxHops: 3 });
          } catch {
            // as above
          }
          const sent = rec.last("/v1/graph/shortest-path");
          assert.ok(sent, "graphShortestPath sent nothing");
          assert.equal(purposeOf(sent), purpose, "graph helper did not carry the default purpose");
        }, (m) => st.diagnostic(m));
      });
    } finally {
      c.close();
    }
  });

  test("SDK-17 agent memory: remember, recall, forget", async (t) => {
    const c = mkClient();
    try {
      const content = `the deploy key rotates on ${RUN}`;
      const query = `deploy key ${RUN}`;
      const { id } = await c.remember(content, { purpose: PURPOSE });
      assert.ok(id, "remember returned no id");
      const hasId = (r: unknown) => JSON.stringify(r).includes(id);
      const recalled = await waitFor(() => c.recall(query, { purpose: PURPOSE }), hasId, 15_000);
      assert.ok(hasId(recalled), `recall did not return ${id}: ${JSON.stringify(recalled)}`);
      const flag = (recalled as unknown as Record<string, unknown>)["embedding"] as Record<string, unknown> | undefined;
      if (!EMBEDDER) assert.equal(flag?.["mode"], "lexical-fallback", `recall embedding flag: ${JSON.stringify(flag)}`);
      await c.forget(id);
      const after = await waitFor(() => c.recall(query, { purpose: PURPOSE }), (r) => !hasId(r), 15_000);
      assert.ok(!hasId(after), "forgotten memory still recalled");
    } finally {
      c.close();
    }

    await t.test("SDK-17 Memory class add / searchDetailed / forget", async () => {
      const { url, key } = server();
      const m = new Memory(url, { purpose: PURPOSE, bearerToken: key, sessionId: `fn-${RUN}`, timeoutMs: 30_000 });
      const marker = `zephyrine${RUN}`;
      const id = await m.add(`The ${marker} launch window opens on Tuesday`, { memoryClass: "episodic" });
      assert.ok(id, "Memory.add returned no id");
      const has = (r: Record<string, unknown>) => JSON.stringify(r["rows"] ?? r).includes(id);
      const detailed = await waitFor(() => m.searchDetailed(marker, { topK: 5 }), has, 15_000);
      assert.ok(has(detailed), `searchDetailed did not return ${id}`);
      const flag = detailed["embedding"] as Record<string, unknown> | undefined;
      if (!EMBEDDER) assert.equal(flag?.["mode"], "lexical-fallback", `recall embedding flag: ${JSON.stringify(flag)}`);
      await m.forget(id);
      const after = await waitFor(() => m.searchDetailed(marker, { topK: 5 }), (r) => !has(r), 15_000);
      assert.ok(!has(after), "forgotten memory still recalled");
    });
  });
});
