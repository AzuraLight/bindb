// Shared test helpers.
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

/** Whether a process with this pid exists. */
export const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls `cond` every 25 ms until it holds or `ms` passes; returns its last value. */
export async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(25); }
  return cond();
}
