// Shared test helpers.
import { createConnection, createServer, type Socket } from 'node:net';
import { connectionConfig, type ServerConfig } from '../src/driver/config';

/** Database name used on real test servers. */
export const TEST_DB = 'bindb_test';

/** A real test server read from the BINDB_TEST_* environment variables. */
export type TestServer = { host: string; port: number; user: string; password?: string };

/**
 * Reads `BINDB_TEST_<PREFIX>=host:port`, `BINDB_TEST_<PREFIX>_USER` and the optional `BINDB_TEST_<PREFIX>_PASSWORD`.
 * Returns `undefined` when the server is not configured, so its tests can be skipped.
 */
export function testServer(prefix: 'PG' | 'MYSQL'): TestServer | undefined {
  const at = process.env[`BINDB_TEST_${prefix}`];
  const user = process.env[`BINDB_TEST_${prefix}_USER`];
  if (!at || !user) return undefined;
  const i = at.lastIndexOf(':');
  return { host: at.slice(0, i), port: Number(at.slice(i + 1)), user, password: process.env[`BINDB_TEST_${prefix}_PASSWORD`] };
}

/** Builds the connection config for a test server, with optional overrides. */
export function testServerConfig(driver: ServerConfig['driver'], s: TestServer, over: { database?: string; port?: number } = {}) {
  return connectionConfig().driver(driver).host(s.host).port(over.port ?? s.port).database(over.database ?? TEST_DB).user(s.user).build();
}

/** A TCP relay in front of a test server, for faults the server cannot be asked to make. */
export type TcpRelay = {
  /** Port to connect to instead of the server's. */
  port: number;
  /** Closes accepted connections whose number (0-based, in accept order) is in this set, before any byte is relayed. */
  refuse: Set<number>;
  /** Stops relaying server bytes to connection number `n`; the bytes are dropped. */
  stall(n: number): void;
  close(): Promise<void>;
};

/** Starts a {@link TcpRelay} on a free local port in front of `host:port`. */
export function tcpRelay(host: string, port: number): Promise<TcpRelay> {
  const stalled = new Set<number>();
  const sockets = new Set<Socket>();
  const refuse = new Set<number>();
  let count = 0;
  const server = createServer((client) => {
    const n = count++;
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    if (refuse.has(n)) {
      client.destroy();
      return;
    }
    const upstream = createConnection({ host, port });
    sockets.add(upstream);
    upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
    upstream.on('error', () => undefined);
    client.on('close', () => upstream.destroy());
    client.on('data', (b) => upstream.write(b));
    upstream.on('data', (b) => { if (!stalled.has(n)) client.write(b); });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as { port: number }).port,
        refuse,
        stall: (n) => stalled.add(n),
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

/** Whether a process with this pid exists. */
export const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls `cond` every 25 ms until it holds or `ms` passes; returns its last value. */
export async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(25); }
  return cond();
}
