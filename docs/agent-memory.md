# Agent memory

`Memory` is a small, Mem0-style surface over the governed `/v1/memory/*` routes. Its `purpose`
option is required and non-empty (the constructor throws `PurposeError` otherwise): every memory
write and recall is recorded with it.

```typescript
import { Memory } from "@zysec-ai/relata-sdk";

const mem = new Memory("http://localhost:9090", {
  purpose: "agent-notes",
  bearerToken: process.env.RELATA_API_KEY,
  sessionId: "chat-42",        // default session for add/search
  timeoutMs: 30_000,           // default 0 = no timeout
});

const id = await mem.add("Alice prefers dark mode", { confidence: 0.9 });
for (const hit of await mem.search("ui preferences", { topK: 3 })) {
  console.log(hit["id"], hit["content"], hit["score"]);
}
await mem.forget(id);
```

`Memory` is constructed directly: it has no `fromClient` and does not inherit a `RelataClient`'s
key, headers or retry settings. Unlike `RelataClient`, its timeout defaults to none; set
`timeoutMs`. `close()` is a no-op kept for symmetry.

> **Recall without an embedder is lexical.** Without `RELATA_EMBED_URL` on the server, recall
> ranks by token overlap, not meaning; the result's `embedding.mode` is `lexical-fallback`.
> Pass `logger` to `Memory` to have the SDK warn about it. See
> [Search](search.md#the-lexical-fallback).

## Store

| Method | What it does |
|---|---|
| `add(content, { confidence = 1.0, memoryClass = "semantic", sessionId })` | Store one memory; resolves with its id. `memoryClass` is `episodic`, `semantic` or `procedural` |
| `addBatch(items, { sessionId })` | Store many (strings or objects with `content` and optional `confidence`, `memoryClass`, `sessionId`, `purpose`); ids in order, `""` for an item that failed validation |
| `update(memoryId, content)` | Supersede a memory; resolves with the new id |
| `associate(sourceId, targetId, relation)` / `associateBatch(items)` | Link memories with a typed relation (`associateBatch` items use `from_id`, `to_id`, `relation`) |
| `summarise(sourceIds, { summaryContent })` | Produce a summary memory from sources |
| `review(memoryId, "approve" \| "reject", { reason })` | Approve or reject a pending memory (memory from an `external:` origin is hidden from recall until reviewed) |

## Recall

```typescript
const hits = await mem.search("ui preferences", {
  topK: 5,
  minConfidence: 0.5,        // CONFIDENCE
  budgetTokens: 200,         // BUDGET: bound the tokens one recall can return
  recencyHalfLifeSecs: 86400,
});
const detailed = await mem.searchDetailed("ui preferences", { budgetTokens: 200 });
console.log(detailed["rows"], detailed["recall_cost_tokens"], detailed["cancelled"]);
```

`search` resolves with ranked rows (`id`, `content`, `confidence`, `score`, `memory_class`). It
ranks by confidence, recency and relevance and also takes `sessionId`, `asOf` (bi-temporal),
`stabilityDays` and `cancelThreshold`.

To stream a recall over server-sent events, one memory per frame, use the streaming client:

```typescript
import { StreamingClient } from "@zysec-ai/relata-sdk";

for await (const frame of StreamingClient.fromClient(relata).recallStream("ui preferences", "agent-notes", { topK: 5 })) {
  console.log(frame);
}
```

## Inspect and retract

- `get(memoryId)` resolves with one memory or `null`.
- `episodes({ sessionId, asOf })` lists episodes.
- `justify(memoryId)` returns the provenance chain; `resolve(memoryId)` follows supersession to
  the current head.
- `forget(memoryId)` schedules a governed retention retract. It is not a hard delete; it resolves
  with the policy decision (`memory_item_id`, `policy`, `forget_at_ns`).

## Procedures

Versioned agent procedures:

```typescript
await mem.rememberProcedure("agent-1", "onboarding", "Greet, then verify identity");
await mem.recallProcedure("agent-1", { name: "onboarding" });
await mem.recallProcedure("agent-1", { allVersions: true, limit: 10 });
```

## Errors

A non-2xx answer from a memory route throws a `RelataError` carrying `statusCode`, `code`,
`requestId` and the other problem+json fields. It is not one of the per-status subclasses
(`AuthError`, `ForbiddenError`, ...), so branch on `statusCode`. See
[Errors and retries](errors-and-retries.md).

## Framework adapters

The LangChain.js and LlamaIndex.TS adapters wrap `Memory`; see [Adapters](adapters.md). The
server reference is [Agent memory](https://relatadb.dev/docs/reference/agent-memory).

## Example

[`examples/memory-quickstart.ts`](../examples/memory-quickstart.ts)
