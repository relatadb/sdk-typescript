import test from "node:test";
import assert from "node:assert/strict";
import { RelataClient } from "./index.ts";

function setup() {
  const seen: unknown[] = [];
  const f: typeof globalThis.fetch = async (input, init) => {
    seen.push([new URL(String(input)).pathname, JSON.parse(String(init?.body))]);
    return Response.json({ ok: true });
  };
  return { c: new RelataClient({ baseUrl: "http://example.invalid", fetch: f }), seen };
}

const ends = { sourceId: "p1", sourceType: "Person", targetId: "p2", targetType: "Person" };
const wire = { source_id: "p1", source_type: "Person", target_id: "p2", target_type: "Person" };

test("#6922: createLink and createLinks send properties only when given", async () => {
  const { c, seen } = setup();
  await c.createLink({ linkName: "KNOWS", ...ends });
  await c.createLink({ linkName: "KNOWS", ...ends, properties: { since: "2024-01-10", score: 0.9 } });
  await c.createLinks([{ linkName: "KNOWS", ...ends, weight: 2, properties: { verified: true } }]);
  assert.deepEqual(seen, [
    ["/v1/links", { link_name: "KNOWS", ...wire }],
    ["/v1/links", { link_name: "KNOWS", ...wire, properties: { since: "2024-01-10", score: 0.9 } }],
    ["/v1/links/batch", { edges: [{ link_name: "KNOWS", ...wire, weight: 2, properties: { verified: true } }] }],
  ]);
});

test("#6922: listLinks sends only the given filters, encoded", async () => {
  const urls: string[] = [];
  const f: typeof globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    urls.push(u.pathname + u.search);
    return Response.json({ links: [] });
  };
  const c = new RelataClient({ baseUrl: "http://example.invalid", fetch: f });
  await c.listLinks();
  await c.listLinks({ linkName: "KNOWS", sourceId: "p 1", asOfSystem: 5, cursor: "c&1", limit: 10 });
  assert.deepEqual(urls, [
    "/v1/links",
    "/v1/links?link_name=KNOWS&source_id=p+1&as_of_system=5&cursor=c%261&limit=10",
  ]);
});
