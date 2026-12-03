/**
 * Shared support for the TypeScript SDK functional suite (#6897, epic #6885).
 *
 * The suite drives the SDK against a live Relata server and checks every
 * scenario of the shared cross-SDK list (`SDK-01`..`SDK-22`, the
 * sdk-functional test plan for #6886). Each test name starts with its scenario
 * id so the coverage check planned in #6886 can grep for it.
 *
 * Configuration (environment), the same names as the Python suite (#6894):
 *
 * - `RELATA_FUNCTIONAL_URL`: data-plane base URL, e.g. `http://127.0.0.1:9090`.
 * - `RELATA_FUNCTIONAL_API_KEY`: a plain data-plane registry token (no admin role).
 * - `RELATA_SCHEMA_ADMIN_KEY` (optional): a `schema-admin` registry token, for
 *   edge-type registration (SDK-15) and schema branches (SDK-22).
 * - `RELATA_FUNCTIONAL_ADMIN_URL` (optional): the admin listener, passed as `adminBaseUrl`.
 * - `RELATA_FUNCTIONAL_RATE_LIMITED_URL` / `RELATA_FUNCTIONAL_RATE_LIMITED_API_KEY`
 *   (optional): a server started with a low `RELATA_RATE_LIMIT_RPS` for the 429
 *   checks (SDK-03, SDK-20a). Defaults to the main server; those checks skip when
 *   no request is ever rate-limited.
 * - `RELATA_FUNCTIONAL_EMBEDDER` (optional): `1` when the server has an embedding
 *   endpoint. Unset, the search checks expect the `lexical-fallback` /
 *   `no endpoint` embedding flag.
 *
 * Without the URL and key every live test skips with one reason, so `npm test`
 * stays server-free until a CI server is wired in (#6886). The negative
 * controls run without a server.
 *
 * The plan's recording/fault proxy is replaced here by a recording `fetch`
 * passed through the SDK's public `fetch` option: it sees exactly the requests
 * the SDK puts on the wire (headers and body) and can inject 5xx replies
 * without a proxy process. Every non-injected request still reaches the server.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { RelataClient, type RelataClientOptions } from "../../src/index.ts";
import type { EmbeddingFlag } from "../../src/embedding-flag.ts";
import type { HealthResponse, IngestDocumentTaskStatus } from "../../src/types.ts";

function env(...names: string[]): string | undefined {
  for (const name of names) {
    const value = (process.env[name] ?? "").trim();
    if (value) return value;
  }
  return undefined;
}

export const BASE_URL = env("RELATA_FUNCTIONAL_URL")?.replace(/\/+$/, "");
export const API_KEY = env("RELATA_FUNCTIONAL_API_KEY");
export const SCHEMA_ADMIN_KEY = env("RELATA_SCHEMA_ADMIN_KEY");
export const ADMIN_URL = env("RELATA_FUNCTIONAL_ADMIN_URL");
export const RATE_LIMITED_URL = env("RELATA_FUNCTIONAL_RATE_LIMITED_URL") ?? BASE_URL;
export const RATE_LIMITED_KEY = env("RELATA_FUNCTIONAL_RATE_LIMITED_API_KEY") ?? API_KEY;
export const EMBEDDER = env("RELATA_FUNCTIONAL_EMBEDDER") === "1";

export const SKIP_REASON =
  "functional suite needs a live Relata server: set RELATA_FUNCTIONAL_URL and " +
  "RELATA_FUNCTIONAL_API_KEY (#6897; CI server wiring is #6886)";
/** `false` when a server is configured, else the one skip reason (node:test `skip` option). */
export const SKIP: string | false = BASE_URL && API_KEY ? false : SKIP_REASON;
export const NO_SCHEMA_ADMIN =
  "needs RELATA_SCHEMA_ADMIN_KEY (a schema-admin registry token)";

export const PURPOSE = "investigation";
/** Per-run suffix so type names, keys and ids never collide across runs or parallel suites. */
export const RUN = randomUUID().replace(/-/g, "").slice(0, 10);

/** The configured URL/key; only called from tests that do not skip. */
export function server(): { url: string; key: string } {
  assert.ok(BASE_URL && API_KEY, SKIP_REASON);
  return { url: BASE_URL, key: API_KEY };
}

/** A unique object type name for one test: `Fn<Stem><run>`. */
export function typeName(stem: string): string {
  return `Fn${stem.replace(/[^A-Za-z0-9]/g, "")}${RUN}`;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or timeout; return the last result for the caller to assert. */
export async function waitFor<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean = (v) => Boolean(v),
  timeoutMs = 30_000,
  everyMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const last = await fn();
    if (ok(last) || Date.now() > deadline) return last;
    await sleep(everyMs);
  }
}

// --------------------------------------------------------------------------- clients

export function mkClient(over: Partial<RelataClientOptions> = {}): RelataClient {
  const { url, key } = server();
  const opts: RelataClientOptions = {
    baseUrl: url,
    bearerToken: key,
    defaultPurpose: PURPOSE,
    timeoutMs: 60_000,
    ...(ADMIN_URL !== undefined ? { adminBaseUrl: ADMIN_URL } : {}),
    ...over,
  };
  return new RelataClient(opts);
}

/** A client holding the schema-admin key, or `undefined` when it is not configured. */
export function mkSchemaAdmin(over: Partial<RelataClientOptions> = {}): RelataClient | undefined {
  return SCHEMA_ADMIN_KEY === undefined ? undefined : mkClient({ bearerToken: SCHEMA_ADMIN_KEY, ...over });
}

// --------------------------------------------------------------------------- raw HTTP oracle

/**
 * The raw-HTTP oracle: `POST /v1/query` with the data key and plain `fetch`, no
 * SDK on the path, so a bug that is symmetric in the SDK cannot hide.
 */
export async function oracle(sql: string, purpose = PURPOSE): Promise<Array<Record<string, unknown>>> {
  const { url, key } = server();
  const res = await fetch(`${url}/v1/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ purpose, sql }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `oracle ${sql} -> ${res.status} ${text.slice(0, 300)}`);
  const body = JSON.parse(text) as Record<string, unknown>;
  const rows = Array.isArray(body["data"]) ? body["data"] : Array.isArray(body["rows"]) ? body["rows"] : [];
  return rows as Array<Record<string, unknown>>;
}

/** Poll the oracle until it returns at least `want` rows. */
export async function oracleRows(sql: string, want: number, timeoutMs = 30_000): Promise<Array<Record<string, unknown>>> {
  return waitFor(() => oracle(sql), (r) => r.length >= want, timeoutMs);
}

/** A raw request on the data plane (status, headers, parsed JSON body). */
export async function raw(
  method: string,
  path: string,
  opts: { key?: string | null; body?: unknown } = {},
): Promise<{ status: number; headers: Headers; json: Record<string, unknown> | undefined; text: string }> {
  const { url, key } = server();
  const headers: Record<string, string> = {};
  const token = opts.key === undefined ? key : opts.key;
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${url}${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json, text };
}

// --------------------------------------------------------------------------- recording / fault fetch

export interface Recorded {
  method: string;
  url: string;
  path: string;
  search: string;
  headers: Headers;
  body: string | undefined;
  status: number;
  responseHeaders: Headers;
  /** Response body, kept for error replies only. */
  responseBody: string | undefined;
  injected: boolean;
  at: number;
}

export interface Injection {
  method?: string;
  path: string;
  status: number;
  times: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/**
 * A `fetch` that records every request the SDK sends (method, path, headers,
 * body) and its response status, and can answer the next N matching requests
 * itself (fault injection) instead of forwarding them.
 */
export class RecordingFetch {
  readonly requests: Recorded[] = [];
  readonly #injections: Injection[] = [];

  inject(i: Injection): void {
    this.#injections.push({ ...i });
  }

  to(path: string, method?: string): Recorded[] {
    return this.requests.filter((r) => r.path === path && (method === undefined || r.method === method));
  }

  last(path?: string): Recorded | undefined {
    const list = path === undefined ? this.requests : this.to(path);
    return list[list.length - 1];
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(href);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = typeof init?.body === "string" ? init.body : undefined;
    const at = Date.now();
    const hit = this.#injections.find(
      (i) => i.times > 0 && i.path === u.pathname && (i.method === undefined || i.method === method),
    );
    let res: Response;
    if (hit) {
      hit.times -= 1;
      const text = hit.body === undefined ? "" : JSON.stringify(hit.body);
      res = new Response(text, {
        status: hit.status,
        headers: { "content-type": "application/problem+json", ...(hit.headers ?? {}) },
      });
    } else {
      res = await globalThis.fetch(input, init);
    }
    const responseBody = res.status >= 400 ? await res.clone().text() : undefined;
    this.requests.push({
      method, url: href, path: u.pathname, search: u.search, headers, body,
      status: res.status, responseHeaders: res.headers, responseBody, injected: hit !== undefined, at,
    });
    return res;
  };
}

// --------------------------------------------------------------------------- expected failures

/**
 * Run a check that is a known SDK gap (plan section 3.5). It passes when the
 * check fails with an assertion, and fails with "fixed? remove expectGap(#N)"
 * when the check passes, so the fix PR has to remove the marker. Any other
 * error (network, unexpected HTTP status) is not the gap and is rethrown.
 */
export async function expectGap(
  ticket: string,
  what: string,
  fn: () => Promise<void>,
  diag?: (msg: string) => void,
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof assert.AssertionError) {
      diag?.(`expected failure ${ticket} (${what}): ${err.message.split("\n")[0]}`);
      return;
    }
    throw err;
  }
  assert.fail(`fixed? remove expectGap(${ticket}): ${what} now passes`);
}

// --------------------------------------------------------------------------- value checks
// Used by the live tests and fed deliberately wrong values by the negative controls.

export function checkHealth(h: HealthResponse): void {
  assert.equal(h.status, "ok", `node not healthy: ${JSON.stringify(h)}`);
  assert.ok(h.nodeId, "health must name the node");
}

export function checkTaskComplete(task: IngestDocumentTaskStatus, want: number): void {
  assert.equal(task.status, "complete", `task not complete: ${JSON.stringify(task)}`);
  assert.equal(task.rowsWritten, want, `rows_written: ${JSON.stringify(task)}`);
  assert.equal(task.rowsDropped, 0, `rows_dropped: ${JSON.stringify(task)}`);
}

/** Receipt members that legitimately differ between an original write and its replay. */
const REPLAY_VOLATILE = new Set(["idempotent_replay", "elapsed_ms", "processing_time_ms", "request_id", "replayed"]);

export function checkReplay(
  first: Record<string, unknown>,
  replay: Record<string, unknown>,
  replayHeader: string | null = null,
): void {
  assert.ok(
    replay["idempotent_replay"] === true || replayHeader === "true",
    `retry was not a replay: ${JSON.stringify(replay)}`,
  );
  const core = (r: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(r).filter(([k]) => !REPLAY_VOLATILE.has(k)));
  assert.ok(Object.keys(core(first)).length > 0, `original receipt is empty: ${JSON.stringify(first)}`);
  assert.deepEqual(core(replay), core(first), "replay receipt differs from the original");
}

export function checkEmbeddingFlag(flag: EmbeddingFlag | undefined, embedderConfigured = EMBEDDER): void {
  assert.ok(flag, "result carries no `embedding` flag");
  assert.ok(["semantic", "lexical-fallback", "caller-vector"].includes(flag.mode), JSON.stringify(flag));
  if (embedderConfigured) {
    assert.equal(flag.mode, "semantic", JSON.stringify(flag));
    assert.equal(flag.semantic, true, JSON.stringify(flag));
  } else {
    assert.equal(flag.mode, "lexical-fallback", JSON.stringify(flag));
    assert.equal(flag.semantic, false, JSON.stringify(flag));
    assert.equal(flag.reason, "no endpoint", JSON.stringify(flag));
  }
}

/** The HTTP status an SDK error carries (0 when it is not an HTTP error). */
export const statusOf = (e: unknown): number => (e as { statusCode?: number } | null)?.statusCode ?? 0;

/** Await `p` and return what it rejected with; fail if it resolved. */
export async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to reject, it resolved");
}
