// connectivity: sessions of a data source (SessionManager, SessionClient) through the real driver process.
// Row ids (A2, E3, G1, …) refer to the state table of the sessions design.
// SQLite always runs; PostgreSQL/MySQL run when the BINDB_TEST_* variables are set (see connect.test.ts).
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CancellationTokenSource } from 'vscode-jsonrpc/node';
import { connectionConfig, type ConnectionConfig } from '../src/driver/config';
import { DataSourceError, DataSourceRuntime, QueryCancelledError, UnknownResultError } from '../src/connectivity/dataSourceRuntime';
import { ClientClosedError, PendingTransactionError, SessionManager, type Session } from '../src/connectivity/session';
import { ConnectionFactory, type Connection, type ExecuteResult } from '../src/driver/factory';
import type { ExecuteResponse } from '../src/driver/process/protocol';
import { sleep, testServer as server, testServerConfig, waitFor } from './helpers';

const MAIN = join(import.meta.dirname, '..', 'src', 'driver', 'process', 'main.ts');
const dir = mkdtempSync(join(tmpdir(), 'bindb-ses-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const runtimes: DataSourceRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.disconnect();
});

/** A data source and its sessions; the data source is not connected yet. */
function dataSource(config: ConnectionConfig, password?: string) {
  const r = new DataSourceRuntime({ id: `s${runtimes.length}`, config, secrets: async () => ({ password }), host: { modulePath: MAIN, execArgv: ['--import', 'tsx'] } });
  runtimes.push(r);
  const m = new SessionManager(r);
  const lost: Session[] = [];
  m.onTransactionLost((s) => lost.push(s));
  return { r, m, lost };
}

const rowsOf = (r: ExecuteResult | ExecuteResponse) => {
  assert.equal(r.kind, 'rows');
  return r as Extract<ExecuteResult, { kind: 'rows' }>;
};
/** Rejects with a DataSourceError, and returns the transaction state it carries. */
const failure = async (p: Promise<unknown>) => {
  let error: unknown;
  await assert.rejects(p.catch((e) => { error = e; throw e; }), DataSourceError);
  return (error as DataSourceError).transaction;
};

const sqliteFile = join(dir, 's.db');
const sqliteConfig = () => connectionConfig().driver('sqlite').file(sqliteFile).build();
const sqliteOpen = () => ConnectionFactory.connect(sqliteConfig(), {});

describe('sessions (SQLite)', () => {
  let other: Connection;
  before(async () => {
    other = await sqliteOpen();
    await other.query('DROP TABLE IF EXISTS ses_t');
    await other.query('CREATE TABLE ses_t (id INT)');
  });
  after(async () => {
    await other.query('DROP TABLE IF EXISTS ses_t').catch(() => undefined);
    await other.close();
  });
  const fresh = async () => {
    await other.query('DELETE FROM ses_t');
    return dataSource(sqliteConfig());
  };
  /** Ids of `ses_t` as another connection sees them. */
  const seen = async () => rowsOf(await other.execute('SELECT id FROM ses_t ORDER BY id')).rows.map((row) => Number(row[0]));

  it('A1, A13: the mode is shared unless one is chosen', async () => {
    const { m } = await fresh();
    assert.equal(m.mode, 'shared');
  });

  it('A2–A5: in shared mode every client uses one session on the primary connection', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    const b = m.openClient('console');
    const e = m.openClient('dataEditor');
    const i = m.openClient('introspection');
    assert.equal(a.session, b.session);
    assert.equal(a.session, e.session);
    assert.equal(a.session, i.session);
    await a.setAutoCommit(false);
    await e.execute('INSERT INTO ses_t VALUES (1)');
    assert.equal(a.transaction, 'open');
    assert.equal(a.session.connectionId, r.primaryConnectionId);
    assert.deepEqual(r.connectionIds, [r.primaryConnectionId]);
    await a.rollback();
    assert.deepEqual(await seen(), []);
  });

  it('A6: shared with introspection: introspection gets one connection of its own', async () => {
    const { r, m } = await fresh();
    m.setMode('sharedIntrospection');
    const a = m.openClient('console');
    const e = m.openClient('dataEditor');
    const i = m.openClient('introspection');
    const j = m.openClient('introspection');
    assert.equal(a.session, e.session);
    assert.notEqual(a.session, i.session);
    assert.equal(i.session, j.session);
    await a.execute('SELECT 1');
    await i.execute('SELECT 1');
    assert.equal(a.session.connectionId, r.primaryConnectionId);
    assert.notEqual(i.session.connectionId, r.primaryConnectionId);
    assert.equal(r.connectionIds.length, 2);
  });

  it('A7–A9: dedicated: each client opens a connection of its own; closing it closes only that connection', async () => {
    const { r, m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    const b = m.openClient('console');
    const i = m.openClient('introspection');
    await a.execute('SELECT 1');
    await b.execute('SELECT 1');
    await i.execute('SELECT 1');
    const ids = [a.session.connectionId, b.session.connectionId, i.session.connectionId];
    assert.equal(new Set(ids).size, 3);
    assert.ok(!ids.includes(r.primaryConnectionId));
    assert.deepEqual(await a.close(), {});
    assert.ok(!r.connectionIds.includes(ids[0]!));
    assert.equal(b.session.connectionId, ids[1]);
    assert.equal(rowsOf(await b.execute('SELECT 2')).rows[0][0], 2n);
  });

  it('A10, E6: closing a client of the shared session leaves the session, connection and transaction as they are', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    const b = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    assert.deepEqual(await a.close(), {});
    assert.equal(b.transaction, 'open');
    assert.deepEqual(await b.close(), {});
    assert.equal(b.session.transaction, 'open');
    assert.equal(b.session.connectionId, r.primaryConnectionId);
    const c = m.openClient('console');
    assert.equal(c.session, b.session);
    await c.commit();
    assert.deepEqual(await seen(), [1]);
  });

  it('A11: a client opens without connecting; its first request connects the data source', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    assert.equal(r.state, 'disconnected');
    assert.equal(a.session.connectionId, undefined);
    assert.equal(rowsOf(await a.execute('SELECT 1')).rows[0][0], 1n);
    assert.equal(r.state, 'connected');
  });

  it('A12: a new mode applies to clients opened from then on', async () => {
    const { m } = await fresh();
    const a = m.openClient('console');
    await a.execute('SELECT 1');
    m.setMode('dedicated');
    const b = m.openClient('console');
    assert.equal(a.session.owned, false);
    assert.equal(b.session.owned, true);
    assert.equal(m.openClient('console').session.owned, true);
    assert.equal((await a.execute('SELECT 1')).transaction, 'none');
  });

  it('B13: a commit mode set by one client applies to every client of the session', async () => {
    const { m } = await fresh();
    const a = m.openClient('console');
    const b = m.openClient('dataEditor');
    await a.setAutoCommit(false);
    assert.equal(b.autoCommit, false);
    assert.equal((await b.execute('INSERT INTO ses_t VALUES (1)')).transaction, 'open');
    assert.deepEqual(await seen(), []);
    await a.commit();
    assert.deepEqual(await seen(), [1]);
  });

  it('E1, E5: a session with no transaction closes, with or without a choice', async () => {
    const { r, m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    const b = m.openClient('console');
    await a.execute('SELECT 1');
    await b.execute('INSERT INTO ses_t VALUES (1)');
    const ids = [a.session.connectionId!, b.session.connectionId!];
    assert.deepEqual(await a.close(), {});
    assert.deepEqual(await b.close('rollback'), {});
    assert.ok(!r.connectionIds.includes(ids[0]) && !r.connectionIds.includes(ids[1]));
    assert.deepEqual(await seen(), [1]);
  });

  it('E2, E14: closing with a choice commits or rolls back, then closes', async () => {
    const { r, m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    const id = a.session.connectionId!;
    assert.deepEqual(await a.close('commit'), {});
    assert.ok(!r.connectionIds.includes(id));
    const b = m.openClient('console');
    await b.setAutoCommit(false);
    await b.execute('INSERT INTO ses_t VALUES (2)');
    assert.deepEqual(await b.close('rollback'), {});
    assert.deepEqual(await seen(), [1]);
  });

  it('E3: closing with a transaction open and no choice is refused; nothing changes', async () => {
    const { r, m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    const id = a.session.connectionId!;
    await assert.rejects(a.close(), PendingTransactionError);
    assert.equal(a.transaction, 'open');
    assert.equal(a.session.connectionId, id);
    assert.ok(r.connectionIds.includes(id));
    await a.commit();
    assert.deepEqual(await seen(), [1]);
    await a.close();
  });

  it('E7: disconnect with a choice applies it to the open sessions, then disconnects', async () => {
    const { r, m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    const b = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    await b.execute('SELECT 1');
    assert.deepEqual(await m.disconnect('commit'), { failures: [], rolledBack: [] });
    assert.equal(r.state, 'disconnected');
    assert.deepEqual(await seen(), [1]);
  });

  it('E8: disconnect with a transaction open and no choice is refused; nothing changes', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    await assert.rejects(m.disconnect(), PendingTransactionError);
    assert.equal(r.state, 'connected');
    assert.equal(a.transaction, 'open');
    await a.commit();
    assert.deepEqual(await seen(), [1]);
  });

  it('E9: disconnect with no transaction open needs no choice', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    await a.execute('SELECT 1');
    assert.deepEqual(await m.disconnect(), { failures: [], rolledBack: [] });
    assert.equal(r.state, 'disconnected');
  });

  it('E11, E13: reconnect with a choice applies it; the session keeps its commit mode on the new connection', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    assert.deepEqual(await m.reconnect('commit'), { failures: [], rolledBack: [] });
    assert.equal(r.state, 'connected');
    assert.deepEqual(await seen(), [1]);
    assert.equal(a.autoCommit, false);
    assert.equal((await a.execute('INSERT INTO ses_t VALUES (2)')).transaction, 'open');
    assert.deepEqual(await seen(), [1]);
    await a.rollback();
  });

  it('F4: a session in auto-commit mode stays in it on the new connection', async () => {
    const { m } = await fresh();
    const a = m.openClient('console');
    await a.execute('SELECT 1');
    await m.reconnect();
    assert.equal(a.autoCommit, true);
    assert.equal((await a.execute('INSERT INTO ses_t VALUES (1)')).transaction, 'none');
    assert.deepEqual(await seen(), [1]);
  });

  it('E12: reconnect with a transaction open and no choice is refused; nothing changes', async () => {
    const { r, m } = await fresh();
    const a = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    const id = r.primaryConnectionId;
    await assert.rejects(m.reconnect(), PendingTransactionError);
    assert.equal(r.primaryConnectionId, id);
    assert.equal(a.transaction, 'open');
    await a.rollback();
  });

  it('F6, F7, G5: the driver process dies: open sessions lose their transaction at once; the next request reconnects in the same mode', { timeout: 15000 }, async () => {
    const { r, m, lost } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    const b = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    await b.execute('SELECT 1');
    process.kill(r.driverPid!, 'SIGKILL');
    assert.ok(await waitFor(() => r.state === 'failed', 5000));
    assert.deepEqual(lost, [a.session]);
    assert.equal(a.transaction, 'none');
    assert.deepEqual(await b.close(), {});
    assert.equal((await a.execute('INSERT INTO ses_t VALUES (2)')).transaction, 'open');
    assert.equal(r.state, 'connected');
    assert.deepEqual(await seen(), []);
    assert.deepEqual(await a.close('rollback'), {});
  });

  it('G5: the data source is disconnected under an open session: it hears at once and its state is none', async () => {
    const { r, m, lost } = await fresh();
    const a = m.openClient('console');
    await a.setAutoCommit(false);
    await a.execute('INSERT INTO ses_t VALUES (1)');
    await r.disconnect();
    assert.deepEqual(lost, [a.session]);
    assert.equal(a.transaction, 'none');
    assert.deepEqual(await seen(), []);
  });

  it('a closed client refuses requests and opens no connection; closing it again does nothing', async () => {
    const { r, m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    await a.execute('SELECT 1');
    assert.deepEqual(await a.close(), {});
    const ids = r.connectionIds;
    await assert.rejects(a.execute('SELECT 1'), ClientClosedError);
    await assert.rejects(a.setAutoCommit(false), ClientClosedError);
    await assert.rejects(a.commit(), ClientClosedError);
    await assert.rejects(a.rollback(), ClientClosedError);
    assert.deepEqual(r.connectionIds, ids);
    assert.deepEqual(await a.close(), {});
    m.setMode('shared');
    const b = m.openClient('console');
    await b.close();
    await assert.rejects(b.execute('SELECT 1'), ClientClosedError);
  });

  it('G2: a BEGIN of the user in auto-commit mode is a transaction to choose for; the choice runs as a statement', async () => {
    const { m } = await fresh();
    m.setMode('dedicated');
    const a = m.openClient('console');
    await a.execute('BEGIN');
    assert.equal((await a.execute('INSERT INTO ses_t VALUES (1)')).transaction, 'open');
    await assert.rejects(a.close(), PendingTransactionError);
    assert.deepEqual(await a.close('commit'), {});
    assert.deepEqual(await seen(), [1]);
  });
});

const pg = server('PG');
if (pg) {
  describe('sessions (PostgreSQL)', () => {
    let other: Connection;
    before(async () => {
      other = await ConnectionFactory.connect(testServerConfig('postgres', pg), { password: pg.password });
      await other.query('DROP TABLE IF EXISTS ses_p');
      await other.query('CREATE TABLE ses_p (id INT UNIQUE DEFERRABLE INITIALLY DEFERRED)');
    });
    after(async () => {
      await other.query('DROP TABLE IF EXISTS ses_p').catch(() => undefined);
      await other.close();
    });
    const fresh = async () => {
      await other.query('DELETE FROM ses_p');
      return dataSource(testServerConfig('postgres', pg), pg.password);
    };
    const seen = async () => rowsOf(await other.execute('SELECT id FROM ses_p ORDER BY id')).rows.map((row) => Number(row[0]));
    const terminate = async (pid: unknown) => {
      await other.execute('SELECT pg_terminate_backend($1)', [pid]);
      await sleep(300);
    };

    it('D1: a request of another client of the session waits for the running one, then runs in order', async () => {
      const { r, m } = await fresh();
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.execute('SELECT 1');
      const order: string[] = [];
      const pa = a.execute('SELECT pg_sleep(0.5)').then(() => order.push('a'));
      const pb = b.execute('SELECT 1').then(() => order.push('b'));
      await Promise.all([pa, pb]);
      assert.deepEqual(order, ['a', 'b']);
      assert.deepEqual(r.connectionIds, [r.primaryConnectionId]);
    });

    it('D2: a commit of another client waits for the running statement, then commits it', async () => {
      const { m } = await fresh();
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.setAutoCommit(false);
      const order: string[] = [];
      const pa = a.execute('INSERT INTO ses_p SELECT 1 FROM pg_sleep(0.5)').then(() => order.push('a'));
      const pb = b.commit().then((t) => order.push(`commit:${t.transaction}`));
      await Promise.all([pa, pb]);
      assert.deepEqual(order, ['a', 'commit:none']);
      assert.deepEqual(await seen(), [1]);
    });

    it('D3: a statement of another client closes the open result first; the first client then gets UnknownResultError', async () => {
      const { m } = await fresh();
      const a = m.openClient('console');
      const b = m.openClient('console');
      const ra = await a.execute('SELECT g FROM generate_series(1, 5) g', [], 2);
      assert.ok(ra.resultId);
      assert.equal(rowsOf(await b.execute('SELECT 7')).rows[0][0], 7);
      await assert.rejects(a.fetch(ra.resultId), UnknownResultError);
    });

    it('D4: cancelling a statement whose result opens closes that result; the waiting request then runs', async () => {
      const { r, m } = await fresh();
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.execute('SELECT 1');
      const order: string[] = [];
      const cts = new CancellationTokenSource();
      // Either way A ends with no open result: cancelled, or answered without a result id because B closes it.
      const pa = a.execute('SELECT g FROM pg_sleep(0.3), generate_series(1, 5) g', [], 2, cts.token).then(
        (x) => { order.push('a'); return x.resultId; },
        (e) => { order.push(e instanceof QueryCancelledError ? 'a' : 'a-other'); return undefined; },
      );
      setTimeout(() => cts.cancel(), 100);
      const pb = b.execute('SELECT 1').then(() => order.push('b'));
      const [resultId] = await Promise.all([pa, pb]);
      assert.deepEqual(order, ['a', 'b']);
      assert.equal(resultId, undefined);
      assert.deepEqual(r.connectionIds, [r.primaryConnectionId]);
    });

    it('D5: a statement cancelled while the server runs it is not cancelled on the server; the next request waits for it', async () => {
      const { m } = await fresh();
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.execute('SELECT 1');
      const cts = new CancellationTokenSource();
      const start = Date.now();
      const pa = a.execute('SELECT pg_sleep(0.5)', [], undefined, cts.token);
      setTimeout(() => cts.cancel(), 100);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const pb = b.execute('SELECT 1').then(() => Date.now() - start);
      await pa.catch(() => undefined);
      assert.ok((await pb) >= 450);
    });

    it('D7: with introspection on its own connection, introspection does not wait for a running console statement', async () => {
      const { m } = await fresh();
      m.setMode('sharedIntrospection');
      const a = m.openClient('console');
      const i = m.openClient('introspection');
      await a.execute('SELECT 1');
      await i.execute('SELECT 1');
      const order: string[] = [];
      const pa = a.execute('SELECT pg_sleep(0.5)').then(() => order.push('a'));
      const pi = i.execute('SELECT 1').then(() => order.push('i'));
      await Promise.all([pa, pi]);
      assert.deepEqual(order, ['i', 'a']);
    });

    it('D6: a request cancelled while waiting is not sent; the running one is not affected', async () => {
      const { m } = await fresh();
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.execute('SELECT 1');
      const pa = a.execute('SELECT pg_sleep(0.5)');
      const cts = new CancellationTokenSource();
      const pb = b.execute('INSERT INTO ses_p VALUES (1)', [], undefined, cts.token);
      setTimeout(() => cts.cancel(), 100);
      await assert.rejects(pb, QueryCancelledError);
      assert.equal((await pa).kind, 'rows');
      assert.deepEqual(await seen(), []);
    });

    it('a statement cancelled after it ran reports the transaction it opened; closing asks for a choice', async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      await a.setAutoCommit(false);
      const cts = new CancellationTokenSource();
      const p = a.execute('INSERT INTO ses_p SELECT 1 FROM pg_sleep(0.5)', [], undefined, cts.token);
      setTimeout(() => cts.cancel(), 100);
      let error: unknown;
      await assert.rejects(p.catch((e) => { error = e; throw e; }), QueryCancelledError);
      assert.deepEqual((error as QueryCancelledError).transaction, { transaction: 'open', transactionLost: false, connectionLost: false });
      assert.equal(a.transaction, 'open');
      await assert.rejects(a.close(), PendingTransactionError);
      const id = a.session.connectionId!;
      assert.deepEqual(await a.close('rollback'), {});
      assert.ok(!r.connectionIds.includes(id));
      assert.deepEqual(await seen(), []);
    });

    it('a primary connection lost before a reconnect is not replaced again after it', { timeout: 15000 }, async () => {
      const { r, m } = await fresh();
      const a = m.openClient('console');
      await terminate(rowsOf(await a.execute('SELECT pg_backend_pid()')).rows[0][0]);
      await failure(a.execute('SELECT 1'));
      await m.reconnect();
      const primary = r.primaryConnectionId;
      await a.execute('SELECT 1');
      assert.equal(r.primaryConnectionId, primary);
      assert.deepEqual(r.connectionIds, [primary]);
    });

    it('E4: a failed transaction asks for a choice like an open one; the server rolls back even on commit', async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      await a.setAutoCommit(false);
      await a.execute('INSERT INTO ses_p VALUES (1)');
      assert.equal((await failure(a.execute('SELECT 1/0')))?.transaction, 'failed');
      assert.equal(a.transaction, 'failed');
      await assert.rejects(a.close(), PendingTransactionError);
      const id = a.session.connectionId!;
      assert.deepEqual(await a.close('commit'), { rolledBack: true });
      assert.ok(!r.connectionIds.includes(id));
      assert.deepEqual(await seen(), []);
    });

    it('S-48: a commit chosen for a failed transaction is reported rolled back; a chosen rollback is not', async () => {
      const { m } = await fresh();
      m.setMode('dedicated');
      // Auto-commit mode with a BEGIN of the user: the choice runs as a COMMIT statement.
      const a = m.openClient('console');
      await a.execute('BEGIN');
      await failure(a.execute('SELECT 1/0'));
      assert.equal(a.transaction, 'failed');
      assert.deepEqual(await a.close('commit'), { rolledBack: true });
      const b = m.openClient('console');
      await b.setAutoCommit(false);
      await failure(b.execute('SELECT 1/0'));
      assert.deepEqual(await b.close('rollback'), {});
      const c = m.openClient('console');
      await c.setAutoCommit(false);
      await c.execute('INSERT INTO ses_p VALUES (1)');
      assert.deepEqual(await c.close('commit'), {});
      assert.deepEqual(await seen(), [1]);
    });

    it('S-48: disconnect reports the sessions whose chosen commit was rolled back', async () => {
      const { m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.setAutoCommit(false);
      await failure(a.execute('SELECT 1/0'));
      await b.setAutoCommit(false);
      await b.execute('INSERT INTO ses_p VALUES (2)');
      assert.deepEqual(await m.disconnect('commit'), { failures: [], rolledBack: [a.session] });
      assert.deepEqual(await seen(), [2]);
    });

    it('E7, E10: disconnect applies the choice to every open session; one that fails does not stop the rest', async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      const b = m.openClient('console');
      const c = m.openClient('console');
      await a.setAutoCommit(false);
      await a.execute('INSERT INTO ses_p VALUES (1)');
      await a.execute('INSERT INTO ses_p VALUES (1)');
      await b.setAutoCommit(false);
      await b.execute('INSERT INTO ses_p VALUES (2)');
      await c.setAutoCommit(false);
      await c.execute('INSERT INTO ses_p VALUES (3)');
      const report = await m.disconnect('commit');
      assert.equal(report.failures.length, 1);
      assert.equal(report.failures[0].session, a.session);
      assert.ok(report.failures[0].error instanceof DataSourceError);
      assert.deepEqual(report.rolledBack, []);
      assert.equal(r.state, 'disconnected');
      assert.deepEqual(await seen(), [2, 3]);
    });

    it('G3: when the chosen commit fails, the session is closed anyway and the failure is reported', async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      await a.setAutoCommit(false);
      await a.execute('INSERT INTO ses_p VALUES (1)');
      await a.execute('INSERT INTO ses_p VALUES (1)');
      const id = a.session.connectionId!;
      const report = await a.close('commit');
      assert.ok(report.failure instanceof DataSourceError);
      assert.ok(!r.connectionIds.includes(id));
      assert.deepEqual(await seen(), []);
    });

    it('F8, F10, G1: the server ends the primary connection: the error says the transaction is lost; the next call replaces the primary connection in the same mode', { timeout: 15000 }, async () => {
      const { r, m } = await fresh();
      const a = m.openClient('console');
      await a.setAutoCommit(false);
      await a.execute('INSERT INTO ses_p VALUES (1)');
      const old = r.primaryConnectionId!;
      await terminate(rowsOf(await a.execute('SELECT pg_backend_pid()')).rows[0][0]);
      assert.deepEqual(await failure(a.execute('SELECT 1')), { transaction: 'none', transactionLost: true, connectionLost: true });
      assert.equal(a.transaction, 'none');
      assert.deepEqual(await a.close(), {});
      const b = m.openClient('console');
      const next = await b.execute('INSERT INTO ses_p VALUES (2)');
      assert.equal(next.kind === 'update' && next.reconnected, true);
      assert.equal(next.transaction, 'open');
      assert.notEqual(r.primaryConnectionId, old);
      assert.ok(!r.connectionIds.includes(old));
      assert.equal(b.session.connectionId, r.primaryConnectionId);
      await b.commit();
      assert.deepEqual(await seen(), [2]);
    });

    it('F9, F10: the server ends a dedicated connection: closing needs no choice; the next call opens a new connection in the same mode', { timeout: 15000 }, async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      const b = m.openClient('console');
      await a.setAutoCommit(false);
      await b.setAutoCommit(false);
      await a.execute('INSERT INTO ses_p VALUES (1)');
      await b.execute('INSERT INTO ses_p VALUES (2)');
      const [oldA, oldB] = [a.session.connectionId!, b.session.connectionId!];
      await terminate(rowsOf(await a.execute('SELECT pg_backend_pid()')).rows[0][0]);
      await terminate(rowsOf(await b.execute('SELECT pg_backend_pid()')).rows[0][0]);
      await failure(a.execute('SELECT 1'));
      await failure(b.execute('SELECT 1'));
      assert.deepEqual(await b.close(), {});
      const next = await a.execute('INSERT INTO ses_p VALUES (3)');
      assert.equal(next.kind === 'update' && next.reconnected, true);
      assert.equal(next.transaction, 'open');
      assert.notEqual(a.session.connectionId, oldA);
      assert.ok(!r.connectionIds.includes(oldA) && !r.connectionIds.includes(oldB));
      await a.commit();
      assert.deepEqual(await seen(), [3]);
    });
  });
}

const my = server('MYSQL');
if (my) {
  describe('sessions (MySQL)', () => {
    const big = 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<1000) SELECT a.n, b.n FROM t a, t b';
    let other: Connection;
    before(async () => {
      other = await ConnectionFactory.connect(testServerConfig('mysql', my), { password: my.password });
      await other.query('DROP TABLE IF EXISTS ses_m');
      await other.query('CREATE TABLE ses_m (id INT) ENGINE=InnoDB');
    });
    after(async () => {
      await other.query('DROP TABLE IF EXISTS ses_m').catch(() => undefined);
      await other.close();
    });
    const fresh = async () => {
      await other.query('DELETE FROM ses_m');
      return dataSource(testServerConfig('mysql', my), my.password);
    };
    const seen = async () => rowsOf(await other.execute('SELECT id FROM ses_m ORDER BY id')).rows.map((row) => Number(row[0]));

    it('G4: closing a session whose state is unknown closes the result first; with no transaction it needs no choice', { timeout: 15000 }, async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      assert.equal((await a.execute(big, [], 2)).transaction, 'unknown');
      const id = a.session.connectionId!;
      assert.deepEqual(await a.close(), {});
      assert.ok(!r.connectionIds.includes(id));
    });

    it('G4: with a transaction open behind the unknown state, closing asks for a choice', { timeout: 15000 }, async () => {
      const { m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      await a.setAutoCommit(false);
      await a.execute('INSERT INTO ses_m VALUES (1)');
      assert.equal((await a.execute(big, [], 2)).transaction, 'unknown');
      await assert.rejects(a.close(), PendingTransactionError);
      assert.equal(a.transaction, 'open');
      assert.deepEqual(await a.close('commit'), {});
      assert.deepEqual(await seen(), [1]);
    });

    it('G4: disconnect closes results whose state is unknown first, then decides', { timeout: 15000 }, async () => {
      const { r, m } = await fresh();
      m.setMode('dedicated');
      const a = m.openClient('console');
      const b = m.openClient('console');
      assert.equal((await a.execute(big, [], 2)).transaction, 'unknown');
      await b.setAutoCommit(false);
      await b.execute('INSERT INTO ses_m VALUES (1)');
      assert.equal((await b.execute(big, [], 2)).transaction, 'unknown');
      await assert.rejects(m.disconnect(), PendingTransactionError);
      assert.equal(a.transaction, 'none');
      assert.equal(b.transaction, 'open');
      assert.equal(r.state, 'connected');
      assert.deepEqual(await m.disconnect('rollback'), { failures: [], rolledBack: [] });
      assert.deepEqual(await seen(), []);
    });
  });
}
