# Errors and retries

Every SDK error extends `RelataError`, so `err instanceof RelataError` catches them all. The
classes are exported from `@zysec-ai/relata-sdk`.

## Error classes

| Class | Thrown for |
|---|---|
| `PurposeError` | No purpose set (thrown locally before sending), or HTTP 400 that rejects the purpose |
| `BadRequestError` | Any other HTTP 400, for example a SQL parse error |
| `AuthError` | HTTP 401: missing, unknown or revoked API key |
| `ForbiddenError` | HTTP 403: authenticated but not allowed (ACL, or a tenant other than `default`) |
| `NotFoundError` | HTTP 404 (an admin-only route reached through a typed client gets a hint to set `adminBaseUrl`) |
| `ConflictError` | HTTP 409, for example `idempotency-conflict` |
| `PreconditionFailedError` | HTTP 412: a conditional write or `commit` lost; has `currentVersion` and `failedOperation`. Nothing was written |
| `ValidationError` | HTTP 422 |
| `RateLimitedError` | HTTP 429; has `retryAfterSeconds`, `costUnits` and the `X-RateLimit-*` values `rateLimitLimit`, `rateLimitRemaining`, `rateLimitReset`. Extends `QuotaError` |
| `ServerError` | HTTP 5xx |
| `NetworkError` | The server could not be reached, or answered with a redirect (`statusCode` 0) |
| `TimeoutError` | The request exceeded `timeoutMs` (extends `NetworkError`; has `timeoutMs`) |
| `IncompleteQueryStreamError` | A streamed query ended without its verified completion; has `queryId`, `rowsReceived` |
| `StreamingHttpError` | An HTTP error on a streaming or SSE route |
| `RelataError` | Any other status, for example `410 change-feed-resync-required` |

Some errors are thrown as classes the package does not export, so test them by `name` or
`statusCode`: `ResponseTooLargeError` (a body exceeded `maxResponseBytes`; has
`maxResponseBytes`), `ClientClosedError` (a request after `close()`) and the errors of `Memory`
routes (a `RelataError` with the HTTP status, not a per-status subclass).

## Fields on every error

Relata answers errors as RFC 7807 problem+json. The SDK copies the fields onto the error:

| Property | Meaning |
|---|---|
| `statusCode` | HTTP status, or `0` when no HTTP response was received |
| `serverMessage` | The server's `detail` / `error` / `message` text |
| `code` | Machine-readable code. HTTP routes use kebab-case (`access-denied`, `parse-error`); query planner errors use `REL_*` (`REL_PARSE`, `REL_ACL`). Match the literal string |
| `retryable` | `true` when the server says the request can be retried |
| `retryAfterSeconds` | Server retry guidance in seconds. It is not permission to replay a non-idempotent request |
| `requestId` | The `X-Request-ID` of the call; quote it when reporting a problem |
| `queryId` | Server query id, when there is one |
| `typeUrl` | Link to the error's documentation |
| `taskId`, `accepted`, `receiptStatus` | On an accepted-then-uncertain write: poll the task instead of replaying |

```typescript
import {
  AuthError, PurposeError, RateLimitedError, RelataError, TimeoutError,
} from "@zysec-ai/relata-sdk";

try {
  await relata.query("SELECT * FROM Person LIMIT 5");
} catch (err) {
  if (err instanceof PurposeError) {
    // set defaultPurpose on the client or { purpose } on the call
  } else if (err instanceof AuthError) {
    // check the API key (relata token create)
  } else if (err instanceof RateLimitedError) {
    await new Promise((r) => setTimeout(r, (err.retryAfterSeconds ?? 1) * 1000));
  } else if (err instanceof TimeoutError) {
    console.error(`timed out after ${err.timeoutMs} ms`);
  } else if (err instanceof RelataError) {
    console.error(err.statusCode, err.code, err.requestId, err.message);
  } else {
    throw err;
  }
}
```

The catalogue of codes is in [Error codes](https://relatadb.dev/docs/reference/error-codes).

## What the SDK retries

Retries are **off by default**. `createClient(url, { maxRetries: 3, retryBackoffMs: 500 })`
turns them on with exponential backoff (`retryBackoffMs * 2^attempt`). Typed clients built with
`fromClient` inherit the same settings. Even then the SDK only resends requests that are safe to
resend:

- **GET, HEAD and OPTIONS** are retried on network errors and HTTP 502, 503, 504.
- **POST and other non-idempotent verbs are never retried**, so a query, ingest, commit, link or
  memory write that fails is thrown to you. Decide yourself whether to resend; use an
  idempotency key where the route has one.
- **Timeouts are never retried.**
- **`POST /v1/ingest/bulk` is the exception.** It always carries an `Idempotency-Key` (generated
  when you pass none) that is reused on every attempt, so it is retried on network errors and
  502/504, but not on a 503 from Relata, which carries its own verdict.
- **Maintenance pauses.** A 503 whose body names `pause_reason` `rollover_begin`,
  `rollover_commit`, `backup` or `restore` with `retryable: true` was refused before any handler
  ran, so it is resent for every verb after its `Retry-After` (at most 5 s per wait),
  independently of `maxRetries`, until `pauseRetryBudgetMs` (default 30000 per call) is spent.
  Set it to `0` to receive the 503 at once.

Every request carries an `X-Request-ID` (generated per attempt unless you pin one through
`headers`). Pass a `logger` to see retry attempts; the SDK is silent by default.

`FilesClient.upload` and `ObjectClient.followChanges` have their own resume loops; see
[Files](files.md) and [Change feed](change-feed.md). `Memory` has no retry loop.

## Timeouts and response size

`timeoutMs` (default 30000; `0` means no timeout) applies per request, and `QueryOptions.timeoutMs`
overrides it for one query. `maxResponseBytes` caps how much of any single response the client
will buffer (64 MiB by default); for larger results use
[streaming](querying.md#streaming-large-results).
