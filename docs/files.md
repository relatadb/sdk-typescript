# Files

`FilesClient` stores opaque bytes under governed keys through `/v1/files/content` and the
resumable `/v1/files/uploads` session. Storing a file does not parse, extract or index it;
document and media extraction belong to OpenETL. The routes are listed in the
[v1 route reference](https://relatadb.dev/docs/reference/v1-routes).

```typescript
import { createClient, FilesClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", { bearerToken: process.env.RELATA_API_KEY });
const files = FilesClient.fromClient(relata);  // borrows the client's key, timeout and response cap

const meta = await files.put("reports/q3.pdf", pdfBytes, { contentType: "application/pdf" });
console.log(meta.key, meta.size, meta.etag, meta.row_id);

const head = await files.head("reports/q3.pdf");      // FileContent with empty data, or null if missing
const content = await files.get("reports/q3.pdf");    // { data: Uint8Array, etag, contentType, size }
const page = await files.list({ prefix: "reports/", limit: 100 }); // the server's JSON page; paginate with cursor
await files.delete("reports/q3.pdf");
```

- `put` sends the whole `Uint8Array` in one request; the server accepts uploads up to 128 MiB.
  Downloads are capped by the client's `maxResponseBytes` (64 MiB by default); a larger body
  throws a `RelataError` named `ResponseTooLargeError`.
- An omitted `bucket` uses the default bucket. `createFolder(key)` writes a folder marker.
- `put` and `delete` are not retried automatically. After a timeout, check with `head` before
  writing again.
- The client does not expose immutable versions, conditional writes or range requests. `delete`
  acknowledges the deletion; it does not promise physical destruction of every copy.

`FileMetadata` fields (snake_case, as the server sends them): `bucket`, `key`, `row_id`, `size`,
`etag`, `content_type`, `modified_ns`, `is_folder`, `download_url`, `media_work`.

## Resumable uploads

`upload(key, source, opts)` sends a file in chunks (8 MiB by default, `chunkSize` to change)
with one chunk in memory. `source` is a `Uint8Array` or an `UploadSource`
(`{ size, read(offset, length) }`), so you can read from disk without loading the file:

```typescript
const meta = await files.upload("scans/scan.tiff", bytes, { contentType: "image/tiff" });
```

Each chunk is digest-checked. After a retryable failure (409, 422, 429, 502, 503, 504) the loop
re-reads the server's offset and resumes, up to `maxAttempts` (default 5) consecutive failures;
the session is then left in place, and passing its `uploadId` back continues it. For a
`Uint8Array` the whole-file SHA-256 is computed and sent automatically so the server rejects
corrupt content; for an `UploadSource`, pass `sha256` yourself. The lower-level steps are
`startUpload`, `uploadChunk`, `uploadStatus`, `completeUpload` and `abortUpload`.

## Queueing media for processing

Pass `process: true` to `upload` (or `startUpload`) to queue an OpenETL media work item when the
upload commits. `access` carries the access attributes that derived rows inherit (`{}` declares an
open file) and is refused without `process: true`. `put` does not take these options.

```typescript
import { MediaWorkClient } from "@zysec-ai/relata-sdk";

const meta = await files.upload("scans/scan.png", pngBytes, {
  contentType: "image/png",
  process: true,
  access: { classification: "internal" },
});
const workId = meta.media_work?.["work_id"];
if (typeof workId === "string") {
  console.log(await MediaWorkClient.fromClient(relata).get(workId));
}
```

`media_work` is `{ work_id, state, created, status_url }` when an item was queued, or
`{ queued: false, reason, ... }` when it was not (for example a content type that is not image,
audio or video). `files.mediaContent(rowId)` reads the stored bytes of a media row
(`GET /v1/media/{row_id}/content`).

## Cancellation

Hitting the request timeout aborts the client request. It does not abort or roll back server work
that was already accepted.
