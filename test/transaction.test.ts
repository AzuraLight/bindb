// driver: commit mode and transaction state of the three drivers (Connection.setAutoCommit, commit, rollback, and
// the transaction fields of every response).
// Row ids (B4, C7, F1, …) refer to the state table of the sessions design.
// SQLite always runs; PostgreSQL/MySQL run when the BINDB_TEST_* variables are set (see connect.test.ts).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectionConfig } from '../src/driver/config';
import {
  AutoCommitModeError,
  ConnectionFactory,
  errorTransaction,
  StatementCancelledError,
  type Connection,
  type ExecuteResult,
} from '../src/driver/factory';
import { tcpRelay, testServer as server, testServerConfig } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'bindb-tx-'));
after(() => rmSync(dir, { recursive: true, force: true }));

type Driver = 'postgres' | 'mysql' | 'sqlite';
type Dialect = { name: Driver; open: () => Promise<Connection> };

const rowsOf = (r: ExecuteResult) => {
  assert.equal(r.kind, 'rows');
  return r as Extract<ExecuteResult, { kind: 'rows' }>;
};
/** Number of rows of `tx_t` as another connection sees them. */
const seen = async (other: Connection) => Number(rowsOf(await other.execute('SELECT count(*) AS n FROM tx_t')).rows[0][0]);
/** Rejects, and returns the transaction state recorded on the error. */
const failure = async (p: Promise<unknown>) => {
  let error: unknown;
  await assert.rejects(p.catch((e) => { error = e; throw e; }));
  return errorTransaction(error);
};

function transactions(d: Dialect) {
  describe(`${d.name} transactions`, () => {
    let c: Connection;
    let other: Connection;
    before(async () => {
      other = await d.open();
      await other.query('DROP TABLE IF EXISTS tx_t');
      await other.query('CREATE TABLE tx_t (id INT)');
    });
    after(async () => {
      await other.query('DROP TABLE IF EXISTS tx_t').catch(() => undefined);
      await other.close();
    });
    const fresh = async () => {
      await other.query('DELETE FROM tx_t');
      c = await d.open();
      return c;
    };
    const done = () => c.close();

    it('B1, B2, C1: a new connection is in auto-commit mode; a statement opens no transaction', async () => {
      await fresh();
      try {
        assert.equal(c.autoCommit, true);
        const r = await c.execute('SELECT 1 AS one');
        assert.equal(r.transaction, 'none');
        assert.equal(r.transactionLost, false);
        assert.equal((await c.execute('INSERT INTO tx_t VALUES (1)')).transaction, 'none');
        assert.equal(await seen(other), 1);
      } finally { await done(); }
    });

    it('B4–B8: in manual mode the first statement opens a transaction that others do not see', async () => {
      await fresh();
      try {
        const s = await c.setAutoCommit(false);
        assert.equal(c.autoCommit, false);
        assert.equal(s.transaction, 'none');
        assert.equal((await c.execute('INSERT INTO tx_t VALUES (1)')).transaction, 'open');
        assert.equal((await c.execute('INSERT INTO tx_t VALUES (2)')).transaction, 'open');
        assert.equal(await seen(other), 0);
        await c.rollback();
      } finally { await done(); }
    });

    it('B9: switching back to auto-commit commits the open transaction', async () => {
      await fresh();
      try {
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_t VALUES (1)');
        const r = await c.setAutoCommit(true);
        assert.equal(r.transaction, 'none');
        assert.equal(r.rolledBack, false);
        assert.equal(c.autoCommit, true);
        assert.equal(await seen(other), 1);
      } finally { await done(); }
    });

    it('B10: switching back with no transaction open just switches', async () => {
      await fresh();
      try {
        await c.setAutoCommit(false);
        const r = await c.setAutoCommit(true);
        assert.equal(r.transaction, 'none');
        assert.equal(c.autoCommit, true);
        assert.equal((await c.execute('INSERT INTO tx_t VALUES (1)')).transaction, 'none');
      } finally { await done(); }
    });

    it('B14, C2: commit and rollback end the transaction', async () => {
      await fresh();
      try {
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_t VALUES (1)');
        const r = await c.rollback();
        assert.equal(r.transaction, 'none');
        assert.equal(await seen(other), 0);
        await c.execute('INSERT INTO tx_t VALUES (2)');
        const k = await c.commit();
        assert.deepEqual(k, { rolledBack: false, reconnected: false, transaction: 'none', transactionLost: false });
        assert.equal(await seen(other), 1);
      } finally { await done(); }
    });

    it('B15: commit and rollback are refused in auto-commit mode; with no transaction in manual mode they succeed', async () => {
      await fresh();
      try {
        await assert.rejects(c.commit(), AutoCommitModeError);
        await assert.rejects(c.rollback(), AutoCommitModeError);
        await c.setAutoCommit(false);
        assert.equal((await c.commit()).transaction, 'none');
        assert.equal((await c.rollback()).transaction, 'none');
      } finally { await done(); }
    });

    it('C3: an error inside a transaction carries the state', async () => {
      await fresh();
      try {
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_t VALUES (1)');
        const t = await failure(c.execute('SELECT * FROM no_such_table'));
        assert.equal(t?.transaction, d.name === 'postgres' ? 'failed' : 'open');
        assert.equal(t?.connectionLost, false);
        await c.rollback();
      } finally { await done(); }
    });

    it('C4: fetch and close carry the state', async () => {
      await fresh();
      try {
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_t VALUES (1), (2), (3)');
        await c.execute('SELECT id FROM tx_t', [], 1);
        const f = await c.fetch(1);
        assert.equal(f.done, false);
        assert.equal(f.transaction, d.name === 'mysql' ? 'unknown' : 'open');
        const k = await c.closeResult();
        assert.equal(k.transaction, 'open');
        await c.rollback();
      } finally { await done(); }
    });

    it('D6: a statement cancelled while waiting for its turn sends nothing', async () => {
      await fresh();
      try {
        await assert.rejects(c.execute('INSERT INTO tx_t VALUES (1)', [], 0, () => true), StatementCancelledError);
        assert.equal(await seen(other), 0);
      } finally { await done(); }
    });
  });
}

const sqlite: Dialect = { name: 'sqlite', open: () => ConnectionFactory.connect(connectionConfig().driver('sqlite').file(join(dir, 't.db')).build(), {}) };
transactions(sqlite);

const pg = server('PG');
const pgOpen = pg && (() => ConnectionFactory.connect(testServerConfig('postgres', pg), { password: pg.password }));
if (pgOpen) transactions({ name: 'postgres', open: pgOpen });

const my = server('MYSQL');
const myOpen = my && (() => ConnectionFactory.connect(testServerConfig('mysql', my), { password: my.password }));
if (myOpen) transactions({ name: 'mysql', open: myOpen });

describe('sqlite transactions: lazy BEGIN and locks', () => {
  const open = sqlite.open;
  before(async () => {
    const c = await open();
    await c.query('DROP TABLE IF EXISTS tx_s');
    await c.query('CREATE TABLE tx_s (id INT)');
    await c.close();
  });

  it('B15: with no transaction open in manual mode, commit sends nothing (SQLite would fail on COMMIT)', async () => {
    const c = await open();
    try {
      await c.setAutoCommit(false);
      assert.equal((await c.commit()).transaction, 'none');
      assert.equal((await c.rollback()).transaction, 'none');
    } finally { await c.close(); }
  });

  it('B8: turning auto-commit off sends nothing yet: another connection can still write', async () => {
    const c = await open();
    const o = await open();
    try {
      await c.setAutoCommit(false);
      assert.equal((await o.execute('INSERT INTO tx_s VALUES (1)')).kind, 'update');
    } finally { await c.close(); await o.close(); }
  });

  it('B17: in manual mode a SELECT opens the transaction; another connection cannot write until it ends', { timeout: 20000 }, async () => {
    const c = await open();
    const o = await open();
    try {
      await c.setAutoCommit(false);
      assert.equal((await c.execute('SELECT count(*) FROM tx_s')).transaction, 'open');
      await assert.rejects(o.execute('INSERT INTO tx_s VALUES (2)'), /locked/);
      await c.commit();
      assert.equal((await o.execute('INSERT INTO tx_s VALUES (3)')).kind, 'update');
    } finally { await c.close(); await o.close(); }
  });

  it('B12: when the commit of switching back fails, the mode stays manual', { timeout: 20000 }, async () => {
    const c = await open();
    const o = await open();
    try {
      await c.setAutoCommit(false);
      await c.execute('INSERT INTO tx_s VALUES (4)');
      // A reader in the middle of a result holds a shared lock, so the commit cannot finish.
      await o.execute('SELECT id FROM tx_s', [], 1);
      const t = await failure(c.setAutoCommit(true));
      assert.equal(c.autoCommit, false);
      assert.equal(t?.transaction, 'open');
      await o.closeResult();
      await c.rollback();
    } finally { await c.close(); await o.close(); }
  });
});

if (pgOpen) {
  describe('postgres transactions', () => {
    before(async () => {
      const c = await pgOpen();
      await c.query('DROP TABLE IF EXISTS tx_p');
      await c.query('CREATE TABLE tx_p (id INT UNIQUE DEFERRABLE INITIALLY DEFERRED)');
      await c.close();
    });
    after(async () => {
      const c = await pgOpen();
      await c.query('DROP TABLE IF EXISTS tx_p');
      await c.close();
    });
    const count = async (c: Connection) => Number(rowsOf(await c.execute('SELECT count(*) FROM tx_p')).rows[0][0]);

    it('B16: in manual mode a SELECT alone opens the transaction', async () => {
      const c = await pgOpen();
      try {
        await c.setAutoCommit(false);
        assert.equal((await c.execute('SELECT 1')).transaction, 'open');
      } finally { await c.close(); }
    });

    it('B19–B21, S-35: a failed transaction; commit is answered with a rollback', async () => {
      const c = await pgOpen();
      try {
        await c.query('DELETE FROM tx_p');
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_p VALUES (1)');
        assert.equal((await failure(c.execute('SELECT 1/0')))?.transaction, 'failed');
        assert.equal((await failure(c.execute('SELECT 1')))?.transaction, 'failed');
        const r = await c.commit();
        assert.equal(r.rolledBack, true);
        assert.equal(r.transaction, 'none');
        assert.equal(await count(c), 0);
        await c.rollback();
      } finally { await c.close(); }
    });

    it('B22: rollback of a failed transaction', async () => {
      const c = await pgOpen();
      try {
        await c.setAutoCommit(false);
        await failure(c.execute('SELECT 1/0'));
        const r = await c.rollback();
        assert.equal(r.transaction, 'none');
        assert.equal(r.rolledBack, false);
      } finally { await c.close(); }
    });

    it('B12: when the commit of switching back fails, the mode stays manual', async () => {
      const c = await pgOpen();
      try {
        await c.query('DELETE FROM tx_p');
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_p VALUES (1), (1)');
        const t = await failure(c.setAutoCommit(true));
        assert.equal(c.autoCommit, false);
        assert.equal(t?.transaction, 'none');
      } finally { await c.close(); }
    });

    it('F8: the server ends the connection inside a transaction: the error says the transaction and the connection are lost', { timeout: 10000 }, async () => {
      const c = await pgOpen();
      const w = await pgOpen();
      try {
        await c.setAutoCommit(false);
        await c.execute('SELECT 1');
        const pid = rowsOf(await c.execute('SELECT pg_backend_pid()')).rows[0][0];
        await w.execute('SELECT pg_terminate_backend($1)', [pid]);
        await new Promise((r) => setTimeout(r, 300));
        const t = await failure(c.execute('SELECT 1'));
        assert.deepEqual(t, { transaction: 'none', transactionLost: true, connectionLost: true });
      } finally { await c.close().catch(() => undefined); await w.close(); }
    });

    it('F8: the server ends a connection with no transaction: the error says the connection is lost, not a transaction', { timeout: 10000 }, async () => {
      const c = await pgOpen();
      const w = await pgOpen();
      try {
        const pid = rowsOf(await c.execute('SELECT pg_backend_pid()')).rows[0][0];
        await w.execute('SELECT pg_terminate_backend($1)', [pid]);
        await new Promise((r) => setTimeout(r, 300));
        const t = await failure(c.execute('SELECT 1'));
        assert.deepEqual(t, { transaction: 'none', transactionLost: false, connectionLost: true });
      } finally { await c.close().catch(() => undefined); await w.close(); }
    });
  });
}

if (myOpen) {
  describe('mysql transactions', () => {
    const big = 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<1000) SELECT a.n, b.n FROM t a, t b';
    const viaRelay = async (relay: { port: number }) =>
      ConnectionFactory.connect(testServerConfig('mysql', my!, { port: relay.port }), { password: my!.password });
    let other: Connection;
    before(async () => {
      other = await myOpen();
      await other.query('DROP TABLE IF EXISTS tx_m');
      await other.query('CREATE TABLE tx_m (id INT) ENGINE=InnoDB');
    });
    after(async () => {
      await other.query('DROP TABLE IF EXISTS tx_m').catch(() => undefined);
      await other.close();
    });
    const count = async () => Number(rowsOf(await other.execute('SELECT count(*) FROM tx_m')).rows[0][0]);

    it('B18: in manual mode a SELECT without a table opens nothing; a SELECT of an InnoDB table opens the transaction', async () => {
      const c = await myOpen();
      try {
        await c.setAutoCommit(false);
        assert.equal((await c.execute('SELECT 1')).transaction, 'none');
        assert.equal((await c.execute('SELECT * FROM tx_m')).transaction, 'open');
      } finally { await c.close(); }
    });

    it('B23: DDL inside a transaction commits it', async () => {
      const c = await myOpen();
      try {
        await other.query('DELETE FROM tx_m');
        await c.setAutoCommit(false);
        assert.equal((await c.execute('INSERT INTO tx_m VALUES (1)')).transaction, 'open');
        assert.equal((await c.execute('CREATE TABLE IF NOT EXISTS tx_m2 (id INT)')).transaction, 'none');
        assert.equal(await count(), 1);
        await c.execute('DROP TABLE tx_m2');
      } finally { await c.close(); }
    });

    it('C7: a row result is unknown while open; its last fetch and its close report the state', async () => {
      const c = await myOpen();
      try {
        await c.setAutoCommit(false);
        const r = await c.execute('SELECT 1 UNION ALL SELECT 2', [], 1);
        assert.equal(r.transaction, 'unknown');
        const f = await c.fetch(5);
        assert.equal(f.done, true);
        assert.equal(f.transaction, 'none');
        await c.execute('SELECT * FROM tx_m UNION ALL SELECT 1 UNION ALL SELECT 2', [], 1);
        assert.equal((await c.closeResult()).transaction, 'open');
      } finally { await c.close(); }
    });

    it('F1, F2, S-38: opened again while a result was open: manual mode is applied again and the transaction is reported lost', async () => {
      const relay = await tcpRelay(my!.host, my!.port);
      const c = await viaRelay(relay);
      try {
        await other.query('DELETE FROM tx_m');
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_m VALUES (1)');
        relay.refuse.add(1); // the short connection for KILL QUERY
        await c.execute(big, [], 2);
        const r = await c.execute('INSERT INTO tx_m VALUES (2)');
        assert.equal(r.reconnected, true);
        assert.equal(r.transactionLost, true);
        assert.equal(r.transaction, 'open');
        assert.equal(await count(), 0);
        await c.rollback();
      } finally { await c.close(); await relay.close(); }
    });

    it('F5, S-30: when opening again fails, that error does not report the transaction lost; the next success does', async () => {
      const relay = await tcpRelay(my!.host, my!.port);
      const c = await viaRelay(relay);
      try {
        await c.setAutoCommit(false);
        relay.refuse.add(1); // the short connection for KILL QUERY
        relay.refuse.add(2); // opening the connection again
        await c.execute(big, [], 2);
        const t = await failure(c.execute('SELECT 1'));
        assert.equal(t?.transactionLost, false);
        assert.equal(t?.connectionLost, false);
        const r = await c.execute('SELECT 1');
        assert.equal(r.reconnected, true);
        assert.equal(r.transactionLost, true);
      } finally { await c.close(); await relay.close(); }
    });

    it('F8: the server ends the connection inside a transaction: the error says the transaction and the connection are lost', { timeout: 10000 }, async () => {
      const c = await myOpen();
      try {
        await c.setAutoCommit(false);
        await c.execute('INSERT INTO tx_m VALUES (9)');
        const id = rowsOf(await c.execute('SELECT CONNECTION_ID()')).rows[0][0];
        await other.execute(`KILL CONNECTION ${id}`);
        await new Promise((r) => setTimeout(r, 300));
        const t = await failure(c.execute('SELECT 1'));
        assert.deepEqual(t, { transaction: 'none', transactionLost: true, connectionLost: true });
      } finally { await c.close().catch(() => undefined); }
    });
  });
}
