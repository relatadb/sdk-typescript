# Ingest and durability

`POST /v1/query` is read-only. Rows are written through the governed ingest doors, which the SDK
wraps in `IngestClient`, `ObjectClient`, `Namespace.write` and `RelataClient.commit`. The
important question for each call is what its acknowledgement promises.

The server-side contract is in the [ingestion guide](https://relatadb.dev/docs/guides/ingestion).
This page shows the SDK calls for it.

## Which door does what

| SDK call | Route | Acknowledgement |
|---|---|---|
| `IngestClient.bulk(type, rows)` | `POST /v1/ingest` (NDJSON) | **Queued.** Rows validated and admitted to an in-process queue; returns `task_id`. Not yet in the WAL |
| `IngestClient.bulk(type, rows, { idempotencyKey })` (or `onConflict`, `sourceCheckpoint`, `contract`, `mediaWorkClaim`) | `POST /v1/ingest/bulk` | Synchronous: the rows are written before the response |
| `... durability: "sync"` on the `/v1/ingest/bulk` form | `X-Relata-Durability: sync` | WAL fsynced before the response |
| `IngestClient.bulkCsv`, `ingestCdr`; `RelataClient.ingest`, `ingestIter` | `POST /v1/ingest` | Queued |
| `ObjectClient.upsert(type, id, fields)`, `batchUpsert(type, rows)` | `POST /v1/ingest` | Queued |
| `ObjectClient.upsert(..., { expectedVersion })` or `{ ifAbsent: true }` | `PUT /v1/objects/{type}/{id}` | Atomic, durable before it resolves, returns the new `version` |
| `RelataClient.commit(operations)` / `ObjectClient.commit` | `POST /v1/commit` | Up to 64 operations, all or nothing, one durable record |
| `relata.namespace(name).write(rows)`, `IngestClient.ingestAuto` | `POST /v1/ingest/auto` | Schemaless: creates the type with inferred fields if missing |
| `RelataClient.ingestDocument(objects)` | `POST /v1/ingest/bulk` (`queued: true`) | Queued mixed-type rows; poll `ingestDocumentStatus` |
| `RelataClient.appendEvent(request)` | `POST /v1/ingest/events` | Durable (local WAL fsync); exact retries replay the receipt |

> **SDK note.** `durability: "sync"` is only sent on the `/v1/ingest/bulk` form. A plain
> `bulk(type, rows, { durability: "sync" })` with none of `idempotencyKey`, `onConflict`,
> `sourceCheckpoint`, `contract` or `mediaWorkClaim` goes to the queued `/v1/ingest` door
> without the header. Pass an `idempotencyKey` to get a synchronous, durable write.

## Queued ingest and task polling

```typescript
import { createClient, IngestClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", {
  bearerToken: process.env.RELATA_API_KEY,
  defaultPurpose: "etl",
});
const ingest = IngestClient.fromClient(relata);

const receipt = await ingest.bulk("Person", [{ id: "p1", name: "Alice" }]);
if (Number(receipt["rows_rejected"] ?? 0) > 0) {
  console.log(receipt["errors"]);   // schema rejections do not throw
}

let task = await relata.ingestDocumentStatus(String(receipt["task_id"]));
while (task.status === "pending") {
  await new Promise((r) => setTimeout(r, 200));
  task = await relata.ingestDocumentStatus(task.taskId);
}
console.log(task.status, task.rowsWritten, task.rowsDropped, task.dropReasons);
```

`IngestClient.bulk` resolves with the server's receipt as a plain object (snake_case keys:
`task_id`, `rows_queued`, `rows_rejected`, `errors`). `ingestDocumentStatus` reads
`GET /v1/ingest/tasks/{task_id}` for any ingest task and returns camelCase fields (`taskId`,
`status`, `rowsTotal`, `rowsWritten`, `rowsDropped`, `dropReasons`, `outcomeUncertain`, `code`,
`derivedError`, `retryable`, `writeToken`); fields it does not model are kept in `extensions`.
`pending` is the only non-terminal state; `complete`, `partial`, `failed`, `uncertain` and
`incomplete` are terminal, and only rows counted in `rowsWritten` are stored. `uncertain` does not
mean complete.

**What the queued acknowledgement does not promise.** The rows are not in the WAL yet. A crash
after the response and before the writer reaches the batch loses it with no error. If losing a
batch matters, use the synchronous form below, or re-submit a batch whose task does not reach
`complete` (stable ids or an idempotency key keep the re-submission from duplicating rows).

## Synchronous, durable, idempotent ingest

```typescript
const receipt = await ingest.bulk("Person", rows, {
  idempotencyKey: "persons-2026-12-04-batch-17",
  durability: "sync",
});
```

- `idempotencyKey` is sent as `Idempotency-Key`. A retry with the same key and rows replays the
  recorded response without a second write; the same key with different rows is
  `409 idempotency-conflict`.
- Every `/v1/ingest/bulk` request gets an automatic key when you pass none, and the SDK reuses it
  across its own transport retries. Pass your own key to stay exactly-once across separate calls
  (for example after your process restarts).
- `durability: "sync"` holds the response until the WAL is fsynced.
- `onConflict: "upsert" | "skip" | "error"` sets the conflict policy.
- `sourceCheckpoint: { source, position }` advances a durable source checkpoint only after a
  successful synchronous write (requires `durability: "sync"`); read it back with
  `IngestControlClient.fromClient(relata).checkpoint(source)`.
- `contract: { dataset }` validates against a data contract; invalid rows are quarantined
  (`IngestControlClient.listQuarantine`).
- `detectPacks` (any form) sends `X-Detect-Packs` to override SmartIngest detectors for the call.

## Atomic multi-object commits

```typescript
const result = await relata.commit(
  [
    { op: "update", type: "Account", id: "a1", expectedVersion: 17, data: { balance: 90 } },
    { op: "update", type: "Account", id: "a2", expectedVersion: 4, data: { balance: 110 } },
    { op: "create", type: "Transfer", id: "t-8841", data: { from: "a1", to: "a2" } },
  ],
  { idempotencyKey: "order-8841" },
);
console.log(result.commitId, result.operations, result.replayed);
```

A failed `expectedVersion` rejects with `PreconditionFailedError` (HTTP 412) with
`currentVersion` and `failedOperation` set, and nothing is written. A retry with the same
`idempotencyKey` resolves to the original result with `replayed: true`.

For a single object, `ObjectClient.upsert(type, id, fields, { expectedVersion })` sends
`If-Match`, and `{ ifAbsent: true }` sends `If-None-Match: *` (create only); both use the atomic
`PUT /v1/objects/{type}/{id}` door. `ObjectClient.delete(type, id, { expectedVersion })` is the
conditional delete.

## Waiting until a write is searchable

An acknowledgement does not mean the full-text, vector and graph indexes reflect the write yet.
A completed ingest task can carry a freshness block (kept in `extensions`), and
`FreshnessClient.barrier` waits on its token:

```typescript
import { FreshnessClient, freshnessHeaders } from "@zysec-ai/relata-sdk";

const freshness = task.extensions?.["freshness"] as { token?: string } | undefined;
if (freshness?.token) {
  await FreshnessClient.fromClient(relata).barrier(freshness.token, {
    indexes: ["lexical", "vector"],
    waitMs: 2000,
  });
}
```

A token that is not visible within `waitMs` (at most 30000) throws with the server's
`freshness-not-ready` problem. To gate a single read instead, send
`freshnessHeaders(token, { waitMs: 2000 })` as the `headers` of a client used for that read.
`FreshnessClient.status()` reads `GET /v1/freshness/status`.

## Other ingest helpers

- `relata.ingestIter(type, purpose, iterable, batchSize = 500)` streams an iterable or async
  iterable in batches. It resolves with the number of rows sent, not rows written, and discards
  task ids.
- `relata.ingest(objects, { objectType })` is the plain JSON form of the queued door.
- `IngestClient.bulkCsv(type, csvText)` lets the server parse CSV.
- `IngestClient.otlpTraces/otlpLogs/otlpMetrics`, `importStix` and `ingestCdr` accept those
  formats.
- `ObjectClient.get(type, id)` (or `null`), `list(type, { limit, cursor })`, `delete` and
  `deleteWhere(type, where)` read and remove objects.
- `relata.registerType(name, { properties: [...] })` registers a type before ingest; unknown
  types are refused with 400.

## Examples

[`examples/ingest.ts`](../examples/ingest.ts) · [`examples/document-ingest.ts`](../examples/document-ingest.ts)
