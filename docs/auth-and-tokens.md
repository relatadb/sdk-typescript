# Auth and tokens

Relata DB 3.0 has one kind of request credential: an **API key** from the server's token registry.
The SDK sends it as `Authorization: Bearer <key>` on every request.

## Create a key

Keys are created on the admin listener with the admin token, using the server's `relata` CLI
(#7148):

```bash
RELATA_ADMIN_TOKEN_FILE=$PWD/admin.token relata token create --description my-app
# prints the secret once; it is never listed again
```

`relata token create --role schema-admin` creates a schema-admin key, needed for schema-changing
routes such as schema branches, `ontologyMigrate` and `enrichmentRules`. `relata token list`,
`relata token rotate <id>` and `relata token revoke <id>` manage keys. The server credentials
`RELATA_BEARER_TOKEN` and `RELATA_ADMIN_TOKEN` are never accepted on a data request.

See [Security](https://relatadb.dev/docs/guides/security) for the full credential table.

## Pass the key to the SDK

The SDK library reads **no** environment variable. Read the key yourself and pass it as
`bearerToken`. `RELATA_API_KEY` is the name the server's `relata` CLI client commands read, so it
is a sensible name for your application too:

```typescript
import { createClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", {
  bearerToken: process.env.RELATA_API_KEY,
  defaultPurpose: "analytics",
});
```

`createClient(url, options)` is the same as `new RelataClient({ baseUrl: url, ...options })`.
Typed clients built with `XClient.fromClient(relata)` (for example `IngestClient.fromClient`)
reuse the parent's URL, key, headers, timeout and retry settings. `Memory` is constructed
directly and takes its own `bearerToken` option.

**Environment variables outside the library.** Two parts of this package do read the
environment, under their own names:

- The package's small `relata` command (`npx relata health|status|audit|query`) reads
  `RELATA_TOKEN` and `RELATA_PURPOSE`, or `--token` / `--purpose`. It does not read
  `RELATA_API_KEY`, and it is a different program from the server's `relata` CLI that has the
  same name; run it through `npx` so it does not shadow the server binary.
- The scripts in [`examples/`](../examples/) read `RELATA_URL` and `RELATA_TOKEN`.

Put the API key from `relata token create` in whichever variable the tool you run reads.

**Open mode.** A server started with `RELATA_AUTH_MODE=none RELATA_OPEN_DEV_ALLOWED=true` on a
loopback bind accepts requests without a key; leave `bearerToken` unset. Never use open mode
outside local development.

**Single tenant.** Relata DB 3.0 serves only the `default` tenant. Do not set `tenant`; any value
other than `"default"` is refused with 403. Multi-tenancy is a Relata Enterprise DB capability.

## Purpose

Purpose is not a credential, but every query carries one. `defaultPurpose` sets a client default,
and most methods take a `purpose` per call. `RelataClient.query` throws `PurposeError` locally when
neither is set (the server does not require one; see #7179). On the server, purpose mode is
`open` by default: a declared purpose is recorded in the audit log. See
[Querying](querying.md#purpose).

## Rotate and revoke your own key

`TokenClient` wraps the caller's self-service routes under `/v1/auth/tokens/self`:

```typescript
import { createClient, TokenClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", { bearerToken: process.env.RELATA_API_KEY });
const tokens = TokenClient.fromClient(relata);
console.log(await tokens.listSelf());     // GET  /v1/auth/tokens/self
console.log(await tokens.selfAudit());    // GET  /v1/auth/tokens/self/audit
const fresh = await tokens.rotateSelf();  // POST /v1/auth/tokens/self/rotate: carries the new secret
// await tokens.revokeSelf(tokenId);      // DELETE /v1/auth/tokens/self/{id}
```

After `rotateSelf()` the old key stops working: build a new client with the new secret. Creating
keys for others and listing every key stay on the admin listener and are not part of
`TokenClient`.

## Admin listener

`/admin/*` routes are served only on the loopback admin listener (`RELATA_ADMIN_BIND`, default
`127.0.0.1:9091`). The SDK client that calls them is `BackupClient`; pass
`adminBaseUrl: "http://127.0.0.1:9091"` to the client (inherited by `BackupClient.fromClient`)
when the admin listener is split from the data plane. A bare 404 from an admin-only route is
rewritten into a hint naming this option.

## Delegation and extra headers

- `actingAs` / `delegatedBy` send `X-Acting-As` / `X-Delegated-By` for delegated calls.
- `headers: {...}` overlays arbitrary headers on every request; your values win over SDK
  defaults. Pin `X-Request-ID` here to use your own correlation id.
- `fetch` replaces the transport (for tests or instrumentation).

Every request is sent with `redirect: "manual"`, and a 3xx answer is raised as a `NetworkError`,
so the `Authorization` header is never forwarded to a redirect target.

## Example

[`examples/tokens.ts`](../examples/tokens.ts)
