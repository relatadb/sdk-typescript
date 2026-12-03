# Change feed

`GET /v1/changes` is a pull-based, resumable change-data-capture feed of every committed write:
objects, ingest, SQL, links and deletes. The server keeps no per-consumer state; your consumer
stores its own cursor. `ObjectClient` wraps it with three methods.

The feed is **off by default**. Start the server with `RELATA_CHANGE_FEED_ENABLE=true`; while it is
off, reads throw the API error for `404 change-feed-disabled`. Writes made while the feed was off
are not captured. The route is listed in the [v1 route reference](https://relatadb.dev/docs/reference/v1-routes).

## Follow the feed

`followChanges` is an async generator that yields each non-empty page until you stop it,
reconnecting on transient failures:

```typescript
import { createClient, ObjectClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", {
  bearerToken: process.env.RELATA_API_KEY,
  defaultPurpose: "sync",
});
const objects = ObjectClient.fromClient(relata);
const stop = new AbortController();

const cursor = await loadCursor();                 // undefined on first run
for await (const page of objects.followChanges({
  ...(cursor ? { cursor } : { start: "latest" }),  // first run: skip history
  type: ["Person", "Account"],
  waitMs: 20_000,                                  // long-poll when caught up
  signal: stop.signal,
})) {
  for (const event of page.events) await apply(event); // dedupe on event.eventId
  await saveCursor(page.nextCursor);                    // only after the page is processed
}
```

- **At-least-once.** Persist `nextCursor` only after every event in the page is processed, and
  dedupe on `eventId`. After a crash, pass the saved cursor back as `cursor`.
- **Events carry identity, not values.** Each `ChangeEvent` has `eventId`, `seq`, `kind`
  (`create`, `update`, `delete`), `entity` (`object` or `link`), `type`, `id`, `version`,
  `commitId`, `opIndex` and `committedAtNs`; link events add `sourceId` and `targetId`. Pass
  `includeValues: true` (optionally `fields: [...]`) to attach each object's current row as
  `values`, read now and masked like an object read; `valuesOmitted` says why a row is missing.
- **Reconnects.** Network loss, 429 and 5xx are retried from the last delivered cursor with
  exponential backoff (`reconnectBackoffSeconds`, default 0.5, doubling to `maxBackoffSeconds`,
  default 30, honouring the server's retry-after). After `maxReconnects` (default 8) consecutive
  failures the last error is thrown.
- **Polling.** When caught up, the follower waits `pollIntervalSeconds` (default 1), or with
  `waitMs` (at most 25000) long-polls the server instead.
- Stop with the `signal`, or by breaking out of the `for await` loop.

## Resync

A cursor the server can no longer serve throws the API error for
`410 change-feed-resync-required` at once, with no retry. This happens when the feed started a
new history (a boot with the feed off, a restore, an uncertain write) or the cursor fell out of
retention. Re-read the current state, then restart with `start: "latest"`:

```typescript
import { RelataError } from "@zysec-ai/relata-sdk";

try {
  for await (const page of objects.followChanges({ cursor })) { /* ... */ }
} catch (err) {
  if (err instanceof RelataError && err.statusCode === 410) {
    await resnapshot();
    // then: objects.followChanges({ start: "latest" })
  } else {
    throw err;
  }
}
```

## One page at a time

- `changes({ cursor, limit, type, start, waitMs, includeValues, fields })` reads one page:
  `{ feedId, events, nextCursor, hasMore, head, oldest, withheld, ... }`.
- `changePages(opts)` yields pages until `hasMore` is false, then ends; call it again to poll.

## Related streams

`StreamingClient` consumes server-sent event streams that are not resumable by cursor:
`watch(sql, purpose)`, `alerts()` and `graphChanges({ type })`. Use the change feed when you
cannot miss a write.
