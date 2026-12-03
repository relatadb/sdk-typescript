# Querying

`relata.query(sql, options?)` sends `POST /v1/query` and returns a `QueryResult<T>`. The query
path is read-only: write with the [ingest doors](ingest-and-durability.md).

```typescript
import { createClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", {
  bearerToken: process.env.RELATA_API_KEY,
  defaultPurpose: "analytics",
});

interface Person { id: string; name: string }
const result = await relata.query<Person>("SELECT id, name FROM Person ORDER BY name LIMIT 10");
for (const row of result.rows) console.log(row.name);
console.log(result.rowCount, result.queryId, result.processingTimeMs);
```

`QueryResult<T>` fields: `rows` (always an array), `rowCount`, `columns`, `queryId`,
`elapsedMs`, `processingTimeMs`, and when the server sends them `nextCursor`, `truncated`,
`partial`, `provenance`, `graphVersion` and `embedding` (see
[Search](search.md#the-lexical-fallback)). The SQL dialect has its own rules (for example
`SELECT *` row shapes and unsupported aggregates); see the
[SQL reference](https://relatadb.dev/docs/reference/sql) and the
[query cookbook](https://relatadb.dev/docs/reference/query-cookbook).

`QueryOptions`: `purpose`, `timeoutMs` (per call), `dialect`, `matcher`, `queryVector`,
`queryVectorModel`.

## Purpose

Every query declares why it runs. The SDK sends it as the `purpose` field of the request:

```typescript
const relata = createClient(url, { bearerToken, defaultPurpose: "analytics" }); // client default
await relata.query("SELECT COUNT(*) FROM Person", { purpose: "audit" });           // per-call override
```

`query`, `queryWithParams` and the builder throw `PurposeError` before sending when neither a
per-call nor a default purpose is set (the server does not require one; see #7179). On the
server, purpose mode is `open` by default: the purpose is recorded in the audit log and not
checked against a registry. Under enforcement an unregistered purpose is refused with
`PurposeError`.

The SQL `PURPOSE '<id>'` prefix is also accepted inside the statement text, for example
`PURPOSE 'investigation:CASE-42' SELECT * FROM CallEvent`. See
[Governance](https://relatadb.dev/docs/concepts/governance).

Some helpers that build SQL for you do not use `defaultPurpose`: the `graph*` algorithms, the
identity helpers (`resolveIdentity`, `identityCluster`, `sameIdentity`, ...), `convoyDetect` and
`geofence` fall back to `"analytics"` when you pass no purpose, `eraseSubject` always sends
`"gdpr-erasure"` and `exportData` sends `"export"`.

## Time travel with `AS OF`

Relata keeps every version of a row on two time axes: valid time and system time.

```typescript
// Valid time: what was true on 1 June 2024
await relata.query("SELECT * FROM Person AS OF '2024-06-01T00:00:00Z' WHERE id = 'p1'");

// System time: what the database knew on 1 June 2024
await relata.query("SELECT * FROM Person AS OF SYSTEM TIME '2024-06-01T00:00:00Z' WHERE id = 'p1'");
```

A query carries at most one `AS OF` clause. See
[Bi-temporal queries](https://relatadb.dev/docs/reference/bitemporal) for the combinations that
are supported. Link and graph reads take `asOf` / `asOfSystem` options instead (see
[Graph and links](graph-and-links.md)).

## Parameters

Never format user input into SQL. `queryWithParams` binds `$1`, `$2`, ... server-side:

```typescript
await relata.queryWithParams(
  "SELECT * FROM Person WHERE age = $1 AND city = $2",
  [25, "Karachi"],
);
```

Unlike the Python SDK, `?` placeholders are not rewritten: use `$N`. `queryWithParams` honours
`purpose`, `timeoutMs` and `matcher`; it does not send `dialect`, `queryVector` or
`queryVectorModel`.

## Query builder

```typescript
const result = await relata
  .select("Person")
  .columns("id", "name")
  .where("age > 25")
  .asOf("2025-01-01T00:00:00Z")
  .withProvenance()
  .orderBy("name", "ASC")
  .limit(20)
  .execute<{ id: string; name: string }>();

console.log(relata.select("Person").limit(5).toSQL()); // inspect the SQL without running it
```

Builder methods: `columns`, `purpose`, `where`, `asOf`, `withProvenance`, `orderBy`, `limit`,
`offset`, `pathsBetween(source, target, { maxHops })` (returns a `PathsQueryBuilder` with
`purpose`, `limit`, `withProvenance`, `asOf`, `toSQL`, `execute`), `toSQL`, `execute`.
`where()` takes a raw SQL fragment and is **not** parameterised: build it from constants, or use
`queryWithParams` for values.

A separate, dependency-free builder for the JSON query IR is exported from
`@zysec-ai/relata-sdk/builder` (`query()`, `pathsBetween()`, `graph()`); it produces a document,
it does not send it.

## Cypher, GQL and GraphQL

A statement starting with `MATCH` is detected as Cypher. `dialect: "cypher"` or `dialect: "gql"`
selects the language explicitly (sent as `x-query-dialect`), and `matcher: "vf3" | "bfs"` forces
a subgraph matcher for multi-hop patterns:

```typescript
await relata.query("MATCH (n:Person {id: 'p1'}) RETURN *");
await relata.query(
  "MATCH (a:Person)-[:KNOWS]->(b:Person)-[:KNOWS]->(c:Person) RETURN a, b, c",
  { matcher: "vf3" },
);
```

`graphql(query, variables?, operationName?)` runs a GraphQL selection through the same governed
path and resolves with `data`; a non-empty `errors` envelope throws `RelataError`:

```typescript
const people = await relata.graphql('{ Person(limit: 5, where: {name: "Alice"}) { id name } }');
```

`where` takes a single equality predicate. The server reads the GraphQL purpose from the
`x-relata-purpose` header (default `analytics`); `graphql()` does not send `defaultPurpose`, so
set that header through the client's `headers` option if you need another purpose. See the
[GraphQL notes in the SQL reference](https://relatadb.dev/docs/reference/sql).

## Streaming large results

`StreamingClient.queryRows` reads `POST /v1/query/stream` and yields rows as they arrive. Let the
loop finish before treating the result as complete: a missing completion frame, truncation,
transport failure or row-count mismatch throws `IncompleteQueryStreamError` (with `queryId` and
`rowsReceived`). Rows already yielded are not replayed, and breaking out of the loop does not
establish completion.

```typescript
import { StreamingClient } from "@zysec-ai/relata-sdk";

const streaming = StreamingClient.fromClient(relata);
for await (const row of streaming.queryRows("SELECT * FROM Event", { purpose: "analytics" })) {
  handle(row);
}
```

`maxResponseBytes` bounds each NDJSON frame of the stream, not the whole stream. An HTTP error
on a stream throws `StreamingHttpError`.

## Arrow

`streaming.queryArrowRaw(sql, { purpose })` yields the raw Arrow IPC bytes of
`POST /v1/query/arrow` as `Uint8Array` chunks; pass them to your own Arrow reader (for example
`apache-arrow`). The SDK has no typed Arrow table helper.

## Schema and types

`listTypes()`, `typeDetail(name)`, `typeLifecycle(name)`, `querySchema(purpose?)`,
`registerType(name, spec)`, `deregisterType(name)`, `schemaAlter(name, action, column, opts)`,
`listEdgeTypes()` and `registerEdgeType(from, to, label)` read and change the ontology.
`registerType`'s `spec` keys are sent as written, in the server's snake_case. Schema-changing
routes such as `createSchemaBranch`, `ontologyMigrate` and `enrichmentRules` need a schema-admin
key (see [Auth and tokens](auth-and-tokens.md)).

## Examples

[`examples/basic-query.ts`](../examples/basic-query.ts) ·
[`examples/parameterized.ts`](../examples/parameterized.ts) ·
[`examples/bitemporal.ts`](../examples/bitemporal.ts) ·
[`examples/graphql.ts`](../examples/graphql.ts) ·
[`examples/streaming.ts`](../examples/streaming.ts)
