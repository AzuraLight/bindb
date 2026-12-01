// connectivity: DataSourceRuntime. Uses the real driver process entry (src/driver/process/main.ts)
// against SQLite always, and PostgreSQL/MySQL when the BINDB_TEST_* variables are set.
import { describe, it, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectionConfig, type ConnectionConfig, type DriverSecrets } from '../src/driver/config';
import { DataSourceError, DataSourceNotConnectedError, DataSourceRuntime, type DataSourceState } from '../src/connectivity/dataSourceRuntime';
import { alive, sleep, testServer as server, testServerConfig, waitFor } from './helpers';

const MAIN = join(import.meta.dirname, '..', 'src', 'driver', 'process', 'main.ts');
const dir = mkdtempSync(join(tmpdir(), 'bindb-dsr-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const runtimes: DataSourceRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.disconnect();
});

function make(config: ConnectionConfig, secrets: () => Promise<DriverSecrets> = async () => ({})) {
  const r = new DataSourceRuntime({ id: `ds${runtimes.length}`, config, secrets, host: { modulePath: MAIN, execArgv: ['--import', 'tsx'] } });
  runtimes.push(r);
  const states: DataSourceState[] = [];
  r.onStateChange((c) => states.push(c.state));
  return { r, states };
}
const sqlite = (name = 'a.db') => connectionConfig().driver('sqlite').file(join(dir, name)).build();

describe('DataSourceRuntime (SQLite)', () => {
  it('connects: starts the driver process and opens the primary connection', async () => {
    const { r, states } = make(sqlite());
    assert.equal(r.state, 'disconnected');
    await r.connect();
    assert.equal(r.state, 'connected');
    assert.deepEqual(states, ['connecting', 'connected']);
    assert.match(r.serverVersion ?? '', /^\d+\.\d+/);
    assert.ok(r.primaryConnectionId);
    assert.deepEqual(r.connectionIds, [r.primaryConnectionId]);
    assert.ok(r.driverPid && alive(r.driverPid));
  });

  it('concurrent connects share one attempt and one process', async () => {
    const { r, states } = make(sqlite());
    await Promise.all([r.connect(), r.connect(), r.connect()]);
    assert.deepEqual(states, ['connecting', 'connected']);
    assert.equal(r.connectionIds.length, 1);
    await r.connect(); // already connected: nothing happens
    assert.deepEqual(states, ['connecting', 'connected']);
  });

  it('opens and closes extra connections; the primary one is kept', async () => {
    const { r } = make(sqlite());
    await r.connect();
    const a = await r.openConnection();
    const b = await r.openConnection();
    assert.notEqual(a, b);
    assert.equal(new Set(r.connectionIds).size, 3);
    await r.closeConnection(a);
    assert.deepEqual(new Set(r.connectionIds), new Set([r.primaryConnectionId, b]));
    await r.closeConnection(a); // twice: no-op
    await r.closeConnection('no-such-id');
    await r.closeConnection(r.primaryConnectionId!); // primary is closed only by disconnect
    assert.equal(r.connectionIds.length, 2);
  });

  it('disconnects: closes everything and stops the process; a second disconnect does nothing', async () => {
    const { r, states } = make(sqlite());
    await r.connect();
    await r.openConnection();
    const pid = r.driverPid!;
    await r.disconnect();
    assert.equal(r.state, 'disconnected');
    assert.deepEqual(r.connectionIds, []);
    assert.equal(r.primaryConnectionId, undefined);
    assert.equal(r.serverVersion, undefined);
    assert.ok(await waitFor(() => !alive(pid), 2000));
    await r.disconnect();
    assert.deepEqual(states, ['connecting', 'connected', 'disconnected']);
  });

  it('reconnects after disconnect with a new process', async () => {
    const { r } = make(sqlite());
    await r.connect();
    const first = r.driverPid;
    await r.disconnect();
    await r.connect();
    assert.equal(r.state, 'connected');
    assert.notEqual(r.driverPid, first);
  });

  it('openConnection() needs a connected data source', async () => {
    const { r } = make(sqlite());
    await assert.rejects(r.openConnection(), DataSourceNotConnectedError);
  });
});

describe('DataSourceRuntime edge (SQLite)', () => {
  it('a refused connection ends in failed and stops the process', async () => {
    const { r, states } = make(connectionConfig().driver('sqlite').file(join(dir, 'no-such-dir', 'x.db')).build());
    await assert.rejects(r.connect(), DataSourceError);
    assert.equal(r.state, 'failed');
    assert.ok(r.error instanceof DataSourceError);
    assert.equal(r.driverPid, undefined);
    assert.deepEqual(states, ['connecting', 'failed']);
  });

  it('a secrets provider that throws fails without starting a process', async () => {
    const { r } = make(sqlite(), async () => { throw new Error('keychain locked'); });
    await assert.rejects(r.connect(), /keychain locked/);
    assert.equal(r.state, 'failed');
    assert.equal(r.driverPid, undefined);
  });

  it('a driver process crash while connected fails the data source and loses its connections', async () => {
    const { r, states } = make(sqlite());
    await r.connect();
    await r.openConnection();
    process.kill(r.driverPid!, 'SIGKILL');
    assert.ok(await waitFor(() => r.state === 'failed', 3000));
    assert.equal(r.error?.exit?.expected, false);
    assert.equal(r.error?.exit?.signal, 'SIGKILL');
    assert.deepEqual(r.connectionIds, []);
    assert.deepEqual(states, ['connecting', 'connected', 'failed']);
    await assert.rejects(r.openConnection(), DataSourceNotConnectedError);
    await r.connect(); // the user reconnects
    assert.equal(r.state, 'connected');
  });

  it('disconnect() during connect cancels the connect and ends disconnected', async () => {
    const { r, states } = make(sqlite());
    const c = r.connect();
    const d = r.disconnect();
    await assert.rejects(c, /cancelled by disconnect/);
    await d;
    assert.equal(r.state, 'disconnected');
    assert.equal(r.driverPid, undefined);
    assert.deepEqual(states, ['connecting', 'disconnected']);
  });

  it('a failed data source can be disconnected', async () => {
    const { r } = make(connectionConfig().driver('sqlite').file(join(dir, 'no-such-dir', 'y.db')).build());
    await r.connect().catch(() => undefined);
    await r.disconnect();
    assert.equal(r.state, 'disconnected');
    assert.equal(r.error, undefined);
  });

  it('a throwing state listener does not break other listeners', async () => {
    const { r, states } = make(sqlite());
    r.onStateChange(() => { throw new Error('listener bug'); });
    await r.connect();
    assert.deepEqual(states, ['connecting', 'connected']);
    assert.equal(r.state, 'connected');
  });
});


const pgAt = server('PG');
describe('DataSourceRuntime (PostgreSQL)', { skip: !pgAt && 'set BINDB_TEST_PG and BINDB_TEST_PG_USER' }, () => {
  if (!pgAt) return;
  it('connects and opens extra connections', async () => {
    const { r } = make(testServerConfig('postgres', pgAt), async () => ({ password: pgAt.password }));
    await r.connect();
    assert.match(r.serverVersion ?? '', /^\d+/);
    await r.openConnection();
    assert.equal(r.connectionIds.length, 2);
  });

  it('reports the driver error code when the database does not exist', async () => {
    const { r } = make(testServerConfig('postgres', pgAt, { database: 'bindb_no_such_db' }), async () => ({ password: pgAt.password }));
    await assert.rejects(r.connect(), (e: unknown) => e instanceof DataSourceError && e.code === '3D000');
    assert.equal(r.state, 'failed');
    assert.equal(r.driverPid, undefined);
  });
});

const myAt = server('MYSQL');
describe('DataSourceRuntime (MySQL)', { skip: !myAt && 'set BINDB_TEST_MYSQL and BINDB_TEST_MYSQL_USER' }, () => {
  if (!myAt) return;
  it('connects and opens extra connections', async () => {
    const { r } = make(testServerConfig('mysql', myAt), async () => ({ password: myAt.password }));
    await r.connect();
    assert.match(r.serverVersion ?? '', /^\d+/);
    await r.openConnection();
    assert.equal(r.connectionIds.length, 2);
  });

  it('reports the driver error code for a wrong password', async () => {
    const { r } = make(testServerConfig('mysql', myAt), async () => ({ password: 'bindb-wrong-password' }));
    await assert.rejects(r.connect(), (e: unknown) => e instanceof DataSourceError && e.code === 'ER_ACCESS_DENIED_ERROR');
    assert.equal(r.state, 'failed');
  });
});

// ---- review edge cases ----
describe('DataSourceRuntime review edges', () => {
  it('connection ids are not reused after reconnecting (a stale id cannot close a new connection)', async () => {
    const { r } = make(sqlite());
    await r.connect();
    const old = await r.openConnection();
    await r.disconnect();
    await r.connect();
    const fresh = await r.openConnection();
    assert.notEqual(fresh, old);
    assert.notEqual(r.primaryConnectionId, old);
    await r.closeConnection(old); // stale id from the previous process
    assert.ok(r.connectionIds.includes(fresh));
  });

  it('disconnect() aborts a connect stuck waiting for secrets', async () => {
    const { r, states } = make(sqlite(), () => new Promise(() => {})); // never answers
    const c = r.connect();
    await sleep(50);
    const t = Date.now();
    await r.disconnect();
    assert.ok(Date.now() - t < 2000, 'disconnect must not wait for a stuck connect');
    await assert.rejects(c);
    assert.equal(r.state, 'disconnected');
    assert.equal(r.driverPid, undefined);
    assert.deepEqual(states, ['connecting', 'disconnected']);
    r.disconnect(); // keep afterEach quick
  });

  it('disconnect() aborts a connect stuck on an unreachable host', async (t) => {
    // 10.255.255.1 is a non-routable address: the TCP connect usually hangs (pg has no connect timeout by default)
    const cfg = connectionConfig().driver('postgres').host('10.255.255.1').port(5432).database('x').user('x').build();
    const { r, states } = make(cfg);
    const c = r.connect().catch((e: unknown) => e);
    await sleep(1500);
    if (r.state !== 'connecting') {
      await c;
      t.skip(`this network refused the address at once (state ${r.state}), so nothing hung`);
      return;
    }
    const started = Date.now();
    await r.disconnect();
    assert.ok(Date.now() - started < 3000, 'disconnect must not wait for a stuck connect');
    await c;
    assert.equal(r.state, 'disconnected');
    assert.equal(r.driverPid, undefined);
    assert.equal(states.at(-1), 'disconnected');
  });

  it('a connect after an aborted connect works', async () => {
    let release!: (s: DriverSecrets) => void;
    let first = true;
    const { r } = make(sqlite(), () => (first ? (first = false, new Promise((res) => { release = res; })) : Promise.resolve({})));
    const c = r.connect().catch(() => undefined);
    await sleep(50);
    await r.disconnect();
    release({}); // the old secrets arrive late; they must not revive the old attempt
    await c;
    assert.equal(r.state, 'disconnected');
    await r.connect();
    assert.equal(r.state, 'connected');
  });

  it('a driver crash during disconnect ends disconnected without a failed event', async () => {
    const { r, states } = make(sqlite());
    await r.connect();
    for (let i = 0; i < 5; i++) await r.openConnection();
    const pid = r.driverPid!;
    const d = r.disconnect();
    process.kill(pid, 'SIGKILL');
    await d;
    assert.equal(r.state, 'disconnected');
    assert.deepEqual(states, ['connecting', 'connected', 'disconnected']);
  });

  it('openConnection() racing disconnect() leaves no connection ids behind', async () => {
    const { r } = make(sqlite());
    await r.connect();
    const opens = Array.from({ length: 5 }, () => r.openConnection().catch(() => undefined));
    await r.disconnect();
    await Promise.all(opens);
    assert.equal(r.state, 'disconnected');
    assert.deepEqual(r.connectionIds, []);
  });
});
