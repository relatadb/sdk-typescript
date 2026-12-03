# Relata TypeScript SDK

TypeScript SDK for [Relata DB](https://relatadb.dev), the governed temporal data engine.

- **Package:** `@zysec-ai/relata-sdk` on npm · ESM · Node.js 18+, Deno, Bun and browsers (anywhere
  with native `fetch`) · no runtime dependencies
- **Repo:** [github.com/relatadb/sdk-typescript](https://github.com/relatadb/sdk-typescript). Open
  issues and pull requests there.
- **Docs:** [relatadb.dev/docs/sdks/typescript](https://relatadb.dev/docs/sdks/typescript)
- **By:** [ZySec AI](https://zysec.ai) · hello@zysec.ai

**Server compatibility.** SDK 3.0.x calls the `/v1` routes of a Relata DB 3.0.x server. Keep the
SDK and the server on the same major.minor version; 2.x SDKs call unversioned routes and get 404
from a 3.0 server. See [compatibility](https://relatadb.dev/docs/compatibility).

## Quick start (5 minutes)

### 1. Start a server and create an API key

Follow the [quickstart](https://relatadb.dev/docs/quickstart) to run `relata serve`. Then create
an API key with the admin token and export it:

```bash
RELATA_ADMIN_TOKEN_FILE=$PWD/admin.token relata token create --description typescript-sdk
export RELATA_API_KEY=<the secret it printed; it is shown once>
```

On your own machine you can skip keys with the loopback-only open mode
(`RELATA_AUTH_MODE=none RELATA_OPEN_DEV_ALLOWED=true relata serve`).

Relata DB 3.0 is single-tenant, so you do not pass a tenant.

### 2. Install

```bash
npm install @zysec-ai/relata-sdk
# or
yarn add @zysec-ai/relata-sdk
# or
bun add @zysec-ai/relata-sdk
```

### 3. Connect, ingest, query

Save as `quickstart.mjs` and run `node quickstart.mjs`:

```typescript
import { createClient, IngestClient } from "@zysec-ai/relata-sdk";

// The SDK reads no environment variables: pass the key yourself.
// RELATA_API_KEY is the name the relata server CLI uses; undefined works in open mode.
const relata = createClient("http://localhost:9090", {
  bearerToken: process.env.RELATA_API_KEY,
  defaultPurpose: "analytics",
});

console.log((await relata.health()).status); // "ok"

// Writes go through the governed ingest door: /v1/query is read-only.
const ingest = IngestClient.fromClient(relata);
const receipt = await ingest.bulk("Person", [
  { id: "p1", name: "Alice", email: "alice@example.com" },
  { id: "p2", name: "Bob", email: "bob@example.com" },
]);

// The default ingest is queued: wait for the background writer.
let task = await relata.ingestDocumentStatus(String(receipt["task_id"]));
while (task.status === "pending") {
  await new Promise((r) => setTimeout(r, 200));
  task = await relata.ingestDocumentStatus(task.taskId);
}
console.log(task.status, task.rowsWritten); // complete 2

const result = await relata.query("SELECT * FROM Person WHERE name = 'Alice'");
for (const row of result.rows) console.log(row);

const hits = await relata.search({ query: "alice", type: "Person", limit: 5 });
for (const hit of hits.hits) console.log(hit.id, hit.score);
```

Every query needs a purpose: set `defaultPurpose` on the client (as above) or pass `{ purpose }`
per call. Without one the SDK throws `PurposeError` before sending the request (the server does
not require one; see #7179).

> **Semantic search needs an embedder.** Without `RELATA_EMBED_URL` on the server, vector
> similarity, hybrid search and memory recall rank by token overlap, and results carry
> `embedding.mode = "lexical-fallback"`. The SDK parses that flag onto `QueryResult.embedding`
> and logs a warning only when you pass a `logger`. See [Search](docs/search.md).

## Guides

| Guide | Covers |
|---|---|
| [Auth and tokens](docs/auth-and-tokens.md) | API keys, `bearerToken`, self-service token rotation, the admin listener |
| [Ingest and durability](docs/ingest-and-durability.md) | Queued vs synchronous ingest, idempotency keys, task polling, freshness barriers, atomic commits |
| [Querying](docs/querying.md) | SQL, `PURPOSE`, `AS OF`, parameters, the query builder, Cypher, GraphQL, streaming, Arrow |
| [Search](docs/search.md) | Full-text search, `namespace().query()`, hybrid search, `SIMILAR TO`, the lexical fallback |
| [Graph and links](docs/graph-and-links.md) | Typed links, link history, traversal, shortest path, graph algorithms |
| [Agent memory](docs/agent-memory.md) | `Memory`: add, recall, forget, procedures |
| [Change feed](docs/change-feed.md) | `ObjectClient.changes` / `followChanges` over `GET /v1/changes` |
| [Files](docs/files.md) | `FilesClient`: buffered and resumable uploads, downloads, listing |
| [Errors and retries](docs/errors-and-retries.md) | Error classes, problem+json fields, what the SDK retries |
| [Adapters](docs/adapters.md) | LangChain.js, LlamaIndex.TS, LangGraph.js |
| [API reference](docs/api-reference.md) | Every typed client and its main methods |

Runnable scripts live in [`examples/`](examples/).

## Async

TypeScript is async-native: every SDK method returns a `Promise`, and streams are
`AsyncIterable`s you consume with `for await`. There are no separate `Async*` classes.

`RelataClient.close()` zeroizes the bearer token; any later request on that client throws.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
