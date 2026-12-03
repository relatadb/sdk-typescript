/**
 * Ephemeral Relata server helper for integration tests (Node.js only).
 *
 * The server starts with a boot `RELATA_BEARER_TOKEN` and a
 * `RELATA_ADMIN_TOKEN` (it refuses to start without both); the helper then
 * mints a real API key on the loopback admin listener (`POST /admin/tokens`,
 * the same as `relata token create`). `token` is that API key: 3.0 never
 * accepts `RELATA_BEARER_TOKEN` or `RELATA_ADMIN_TOKEN` on a data request
 * (#7183).
 *
 * Usage (Jest / Vitest):
 *
 * ```ts
 * import { spawnEphemeral } from './_ephemeral';
 *
 * describe('relata integration', () => {
 *   let server: Awaited<ReturnType<typeof spawnEphemeral>>;
 *   beforeAll(async () => { server = await spawnEphemeral(); });
 *   afterAll(() => server.stop());
 *
 *   it('health', async () => {
 *     const r = await fetch(`http://127.0.0.1:${server.port}/health`);
 *     expect(r.ok).toBe(true);
 *   });
 * });
 * ```
 */

import * as child_process from 'child_process';
import * as net from 'net';

/** Pick a free TCP port by asking the OS for one. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/** Poll until a TCP connection succeeds or timeout (ms). */
async function waitReady(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`relata on port ${port} did not start within ${timeoutMs} ms`);
}

export interface EphemeralServer {
  port: number;
  /** API key minted on the admin listener; use it as the client's `bearerToken`. */
  token: string;
  baseUrl: string;
  /** Loopback admin listener (`RELATA_ADMIN_BIND`). */
  adminUrl: string;
  /** Admin token for `/admin/*` calls on `adminUrl`. */
  adminToken: string;
  stop(): void;
}

/**
 * Spawn a `relata serve` process on a random port, mint an API key, and
 * resolve when ready.
 */
export async function spawnEphemeral(): Promise<EphemeralServer> {
  const port = await freePort();
  const adminPort = await freePort();
  const bootToken = process.env['RELATA_TEST_BOOT_TOKEN'] ?? 'relata-test-boot';
  const adminToken = process.env['RELATA_TEST_ADMIN_TOKEN'] ?? 'relata-test-admin';
  const bin = process.env['RELATA_BIN'] ?? 'relata';

  const proc = child_process.spawn(bin, ['serve'], {
    env: {
      ...process.env,
      RELATA_PORT: String(port),
      RELATA_ADMIN_BIND: `127.0.0.1:${adminPort}`,
      RELATA_BEARER_TOKEN: bootToken,
      RELATA_ADMIN_TOKEN: adminToken,
      RELATA_LOG_LEVEL: 'warn',
    },
    stdio: 'ignore',
  });

  const adminUrl = `http://127.0.0.1:${adminPort}`;
  let token: string;
  try {
    await waitReady(port);
    await waitReady(adminPort);
    const resp = await fetch(`${adminUrl}/admin/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'sdk-typescript-ephemeral' }),
    });
    if (!resp.ok) throw new Error(`minting an API key failed: HTTP ${resp.status}`);
    token = String(((await resp.json()) as { secret?: unknown }).secret ?? '');
    if (token === '') throw new Error('minting an API key returned no secret');
  } catch (err) {
    proc.kill();
    throw err;
  }

  return {
    port,
    token,
    baseUrl: `http://127.0.0.1:${port}`,
    adminUrl,
    adminToken,
    stop: () => { proc.kill(); },
  };
}
