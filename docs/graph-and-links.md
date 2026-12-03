# Graph and links

Relata stores relationships as typed, bi-temporal **links** between objects. Links are written
through `/v1/links` and read by the graph doors and SQL graph operators.

## Declare an edge type

```typescript
await relata.registerEdgeType("Person", "Organization", "WORKS_AT"); // POST /v1/types/edges
console.log(await relata.listEdgeTypes());
```

## Create links

```typescript
await relata.createLink({
  linkName: "WORKS_AT",
  sourceId: "p1", sourceType: "Person",
  targetId: "org-1", targetType: "Organization",
  properties: { role: "engineer", since: 2021 },
  validFrom: "2021-03-01T00:00:00Z",   // default: now; omit validTo for a still-open link
});
```

`properties` is a flat map: up to 64 entries, names that do not start with `_`, values a string
(up to 4096 bytes), a boolean or a finite number. Anything else is `400 invalid-link-properties`.
Times are integer nanoseconds or UTC ISO-8601.

For many edges use `createLinks`, which sends `POST /v1/links/batch` (up to 5000 edges):

```typescript
const receipt = await relata.createLinks(
  [
    { linkName: "KNOWS", sourceId: "p1", sourceType: "Person",
      targetId: "p2", targetType: "Person", weight: 0.8 },
    { linkName: "KNOWS", sourceId: "p2", sourceType: "Person",
      targetId: "p3", targetType: "Person" },
  ],
  { idempotencyKey: "knows-batch-1", onConflict: "skip", durability: "sync" },
);
```

`onConflict: "update"` replaces a version whose weight or properties changed. Edge versions are
keyed by `(linkName, sourceId, targetId, validFrom, validTo)`, so a retry after a timeout or crash
cannot duplicate an edge; existing versions are counted under `already_present`.

## Read and end links

```typescript
const page = await relata.listLinks({ linkName: "KNOWS", sourceId: "p1", limit: 100 });
for (const link of page.links) {
  console.log(link["link_name"], link["source_id"], link["target_id"], link["properties"]);
}
if (page.next_cursor) {
  await relata.listLinks({ linkName: "KNOWS", sourceId: "p1", cursor: page.next_cursor });
}

// What did the graph look like at a valid time / system time?
await relata.listLinks({ sourceId: "p1", asOf: "2022-01-01T00:00:00Z" });
await relata.listLinks({ sourceId: "p1", asOfSystem: "2022-01-01T00:00:00Z" });

// Close the link now, keeping history; or record it as ended at a valid time.
await relata.deleteLink({ linkName: "WORKS_AT", sourceId: "p1", targetId: "org-1" });
await relata.deleteLink({
  linkName: "WORKS_AT", sourceId: "p1", targetId: "org-1", validTo: "2024-06-30T00:00:00Z",
});
```

`deleteLink` closes every matching current edge and resolves with the server receipt (`deleted`
is zero on a repeat). Like every non-idempotent call, it is never retried automatically.

## Traverse

```typescript
await relata.graphTraverse("p1", { direction: "out", maxDepth: 2, limit: 100 });
await relata.graphShortestPath("p1", "p9", { maxHops: 4 });
await relata.graphTraverse("p1", { maxDepth: 2, asOf: "2022-01-01T00:00:00Z" });
```

`direction` is `"out"` (server default), `"in"` or `"both"`. Both calls take `asOf` and
`asOfSystem`.

In SQL and Cypher:

```typescript
await relata.query("SELECT * FROM PATHS_BETWEEN('p1', 'org-1', max_hops => 4)");
await relata.query("MATCH (a:Person {id: 'p1'})-[:KNOWS]->(b:Person) RETURN b");
await relata.select("Person").pathsBetween("p1", "org-1", { maxHops: 4 }).execute();
```

## Graph algorithms

Each runs as a governed SQL operator over one object type and resolves with the raw
`/v1/query` response. The last argument is the purpose; when omitted it is `"analytics"`, not the
client's `defaultPurpose`.

| Method | Operator |
|---|---|
| `graphPageRank(type, { damping, maxIter, purpose })` | PageRank centrality |
| `graphCommunity(type, purpose?)` | Community detection |
| `graphSCC(type, purpose?)` | Strongly connected components |
| `graphCycles(type, purpose?)` | Cycle detection |
| `graphTriangleCount(type, purpose?)` | Triangle count |
| `graphNodeSimilarity(type, node, purpose?)` | Node similarity |
| `graphLinkPredict(type, fromId, toId, purpose?)` | Link prediction |
| `graphDijkstra(type, fromId, toId, purpose?)` | Weighted shortest path |

## Watching graph changes

`StreamingClient.fromClient(relata).graphChanges({ type: "Person" })` consumes the
`GET /v1/graph/changes` server-sent event stream. For a resumable, cursor-based feed of every
write, including links, use the [change feed](change-feed.md).

## Examples

[`examples/graph-traversal.ts`](../examples/graph-traversal.ts) ·
[`examples/graph-algorithms.ts`](../examples/graph-algorithms.ts)
