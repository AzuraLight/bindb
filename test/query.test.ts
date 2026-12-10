// driver: statement execution (execute, fetch, closeResult) of the three drivers.
// Row ids (A1, B3, …) refer to the state table of the query-execution design.
// SQLite always runs; PostgreSQL/MySQL run when the BINDB_TEST_* variables are set (see connect.test.ts).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectionConfig } from '../src/driver/config';
import { ConnectionFactory, InvalidArgumentError, NoOpenResultError, type Connection, type ExecuteResult } from '../src/driver/factory';
import { tcpRelay, testServer as server, testServerConfig } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'bindb-query-'));
after(() => rmSync(dir, { recursive: true, force: true }));

type Driver = 'postgres' | 'mysql' | 'sqlite';
type Dialect = { name: Driver; open: () => Promise<Connection>; param: (i: number) => string };

/** `n` rows, 1..n, in one column `n`. */
const series = (n: number) => `WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<${n}) SELECT n FROM t`;
const str = (rows: unknown[][]) => rows.map((r) => r.map((v) => (v === null ? null : String(v))));
const rowsOf = (r: ExecuteResult) => {
  assert.equal(r.kind, 'rows');
  return r as Extract<ExecuteResult, { kind: 'rows' }>;
};
/** Rejects with an error whose `code` is `code`. */
const rejectsCode = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: { code?: string }) => e.code === code);

function statements(d: Dialect) {
  describe(`${d.name} statements`, () => {
    let c: Connection;
    before(async () => {
      c = await d.open();
      await c.query('DROP TABLE IF EXISTS q_t');
      await c.query('CREATE TABLE q_t (id INT, v VARCHAR(10))');
    });
    after(async () => {
      await c.query('DROP TABLE IF EXISTS q_t').catch(() => undefined);
      await c.close();
    });

    it('A1: an empty result has its columns, no rows and is done', async () => {
      const r = rowsOf(await c.execute("SELECT 'x' AS a WHERE 1=0"));
      assert.deepEqual(r.columns.map((x) => x.name), ['a']);
      assert.deepEqual(r.rows, []);
      assert.equal(r.done, true);
      assert.equal(c.hasOpenResult, false);
    });

    it('A2: fewer rows than the chunk are all returned and done', async () => {
      const r = rowsOf(await c.execute(series(3), [], 5));
      assert.deepEqual(str(r.rows), [['1'], ['2'], ['3']]);
      assert.equal(r.done, true);
      assert.equal(c.hasOpenResult, false);
    });

    it('A3: exactly N rows are not done; the next fetch is empty and done', async () => {
      const r = rowsOf(await c.execute(series(2), [], 2));
      assert.deepEqual(str(r.rows), [['1'], ['2']]);
      assert.equal(r.done, false);
      assert.equal(c.hasOpenResult, true);
      assert.deepEqual(await c.fetch(2), { rows: [], done: true, transaction: 'none', transactionLost: false });
      assert.equal(c.hasOpenResult, false);
    });

    it('A4, B1, B2: more rows than N stay open; fetch reads chunks; the last one is done and releases it', async () => {
      const r = rowsOf(await c.execute(series(5), [], 2));
      assert.deepEqual(str(r.rows), [['1'], ['2']]);
      assert.equal(r.done, false);
      assert.equal(c.hasOpenResult, true);
      const f1 = await c.fetch(2);
      assert.deepEqual([str(f1.rows), f1.done], [[['3'], ['4']], false]);
      const f2 = await c.fetch(2);
      assert.deepEqual([str(f2.rows), f2.done], [[['5']], true]);
      assert.equal(c.hasOpenResult, false);
    });

    it('A5: INSERT, UPDATE and DELETE report the changed row count', async () => {
      await c.query('DELETE FROM q_t');
      assert.deepEqual(await c.execute("INSERT INTO q_t VALUES (1, 'a'), (2, 'b'), (3, 'c')"), { kind: 'update', affectedRows: 3, reconnected: false, transaction: 'none', transactionLost: false });
      assert.deepEqual(await c.execute("UPDATE q_t SET v = 'z' WHERE id <= 2"), { kind: 'update', affectedRows: 2, reconnected: false, transaction: 'none', transactionLost: false });
      assert.deepEqual(await c.execute('DELETE FROM q_t WHERE id = 3'), { kind: 'update', affectedRows: 1, reconnected: false, transaction: 'none', transactionLost: false });
    });

    it('A6: DDL reports pg null, MySQL 0, SQLite the last DML count', async () => {
      await c.execute("INSERT INTO q_t VALUES (8, 'h'), (9, 'i')");
      await c.execute('DELETE FROM q_t WHERE id >= 8');
      const r = await c.execute('CREATE TABLE q_ddl (x INT)');
      await c.query('DROP TABLE q_ddl');
      const expected = { postgres: null, mysql: 0, sqlite: 2 }[d.name];
      assert.deepEqual(r, { kind: 'update', affectedRows: expected, reconnected: false, transaction: 'none', transactionLost: false });
    });

    if (d.name !== 'mysql') {
      it('A7: INSERT … RETURNING returns rows', async () => {
        const r = rowsOf(await c.execute("INSERT INTO q_t VALUES (7, 'g') RETURNING id"));
        assert.deepEqual(str(r.rows), [['7']]);
        assert.equal(r.done, true);
        await c.execute('DELETE FROM q_t WHERE id = 7');
      });
    }

    it('A8: placeholders bind the parameters; a count mismatch is a database error and the connection stays usable', async () => {
      await c.query('DELETE FROM q_t');
      await c.query("INSERT INTO q_t VALUES (1, 'z'), (2, 'y')");
      const r = rowsOf(await c.execute(`SELECT v FROM q_t WHERE id = ${d.param(1)}`, [1]));
      assert.deepEqual(r.rows, [['z']]);
      if (d.name === 'sqlite') {
        // SQLite runs an unbound parameter as NULL and rejects extra values.
        assert.deepEqual(str(rowsOf(await c.execute('SELECT ? AS a, ? AS b', [1])).rows), [['1', null]]);
        await rejectsCode(c.execute('SELECT ? AS a', [1, 2]), 'ERR_SQLITE_ERROR');
      } else {
        await assert.rejects(c.execute(`SELECT v FROM q_t WHERE id = ${d.param(1)} AND v = ${d.param(2)}`, [1]));
      }
      assert.deepEqual(str(rowsOf(await c.execute('SELECT 1 AS one')).rows), [['1']]);
    });

    if (d.name === 'postgres') {
      it('A9: several statements are 42601 with or without parameters', async () => {
        await rejectsCode(c.execute('SELECT $1::int AS a; SELECT 2 AS b', [1]), '42601');
        await rejectsCode(c.execute('SELECT 1 AS a; SELECT 2 AS b'), '42601');
      });
    } else if (d.name === 'mysql') {
      it('A9: several statements are ER_PARSE_ERROR', async () => {
        await rejectsCode(c.execute('SELECT 1 AS a; SELECT 2 AS b'), 'ER_PARSE_ERROR');
      });
    } else {
      it('A9b: only the first of several statements runs', async () => {
        const r = rowsOf(await c.execute('SELECT 1 AS a; SELECT 2 AS b'));
        assert.deepEqual(r.columns.map((x) => x.name), ['a']);
        assert.deepEqual(str(r.rows), [['1']]);
      });
    }

    it('A10: blank SQL is an argument error raised before the driver (an open result stays open)', async () => {
      await c.execute(series(5), [], 2);
      await assert.rejects(c.execute(''), InvalidArgumentError);
      await assert.rejects(c.execute(' \n\t'), InvalidArgumentError);
      assert.equal(c.hasOpenResult, true);
      await c.closeResult();
    });

    it('A10b: a comment-only statement goes to the driver', async () => {
      const p = c.execute('-- only a comment');
      if (d.name === 'sqlite') await assert.rejects(p, /statement has been finalized/);
      else assert.deepEqual(await p, { kind: 'update', affectedRows: d.name === 'postgres' ? null : 0, reconnected: false, transaction: 'none', transactionLost: false });
    });

    it('A11: an SQL error keeps the driver code, opens no result and the connection stays usable', async () => {
      await rejectsCode(c.execute('SELEC 1'), { postgres: '42601', mysql: 'ER_PARSE_ERROR', sqlite: 'ERR_SQLITE_ERROR' }[d.name]);
      assert.equal(c.hasOpenResult, false);
      assert.deepEqual(str(rowsOf(await c.execute('SELECT 1 AS one')).rows), [['1']]);
    });

    it('A12: columns with the same name are kept', async () => {
      const r = rowsOf(await c.execute('SELECT 1 AS a, 2 AS a'));
      assert.deepEqual(r.columns.map((x) => x.name), ['a', 'a']);
      assert.deepEqual(str(r.rows), [['1', '2']]);
    });

    it('A13: NULL is null', async () => {
      assert.deepEqual(rowsOf(await c.execute('SELECT NULL AS n')).rows, [[null]]);
    });

    it('A14: big integers and decimals: pg and MySQL strings, SQLite bigint', async () => {
      // A small 64-bit integer too: it must not come back as a number while a big one is a string.
      const sql = {
        postgres: 'SELECT 9223372036854775807::int8 AS i, 1.50::numeric AS d, 1::int8 AS s',
        mysql: 'SELECT 9223372036854775807 AS i, CAST(1.50 AS DECIMAL(5,2)) AS d, CAST(1 AS SIGNED) AS s',
        sqlite: 'SELECT 9223372036854775807 AS i, 1 AS s',
      }[d.name];
      const expected = d.name === 'sqlite' ? [[9223372036854775807n, 1n]] : [['9223372036854775807', '1.50', '1']];
      assert.deepEqual(rowsOf(await c.execute(sql)).rows, expected);
    });

    it('A15: binary is a Uint8Array with the same bytes', async () => {
      const sql = d.name === 'postgres' ? "SELECT '\\x0102'::bytea AS b" : "SELECT X'0102' AS b";
      const v = rowsOf(await c.execute(sql)).rows[0][0];
      assert.ok(v instanceof Uint8Array);
      assert.deepEqual([...v], [1, 2]);
    });

    if (d.name !== 'sqlite') {
      it('A16: dates and times are the server text', async () => {
        const sql = "SELECT DATE '2024-01-02' AS dt, TIMESTAMP '2024-01-02 03:04:05.123456' AS ts";
        assert.deepEqual(rowsOf(await c.execute(sql)).rows, [['2024-01-02', '2024-01-02 03:04:05.123456']]);
      });
    }

    it('A17: column types are type names', async () => {
      const r = rowsOf(await c.execute('SELECT id, v FROM q_t'));
      const expected = { postgres: ['INT4', 'VARCHAR'], mysql: ['LONG', 'VAR_STRING'], sqlite: ['INT', 'VARCHAR(10)'] }[d.name];
      assert.deepEqual(r.columns.map((x) => x.type), expected);
    });

    if (d.name === 'sqlite') {
      it('A13b: an expression column has no type', async () => {
        assert.deepEqual(rowsOf(await c.execute('SELECT 1 + 1 AS x')).columns, [{ name: 'x', type: null }]);
      });
    }

    it('B3: fetching a result that ended is an error', async () => {
      await c.execute(series(2), [], 5);
      await assert.rejects(c.fetch(), NoOpenResultError);
    });

    it('B5: fetching a closed or replaced result is an error', async () => {
      await c.execute(series(5), [], 2);
      await c.closeResult();
      await assert.rejects(c.fetch(), NoOpenResultError);
      await c.execute(series(5), [], 2);
      await c.execute('SELECT 1 AS one');
      await assert.rejects(c.fetch(), NoOpenResultError);
    });

    it('B6: fetch size 0 means 200; a negative or fractional size is an argument error and the result stays open', async () => {
      await c.execute(series(450), [], 1);
      assert.equal((await c.fetch(0)).rows.length, 200);
      await assert.rejects(c.fetch(-1), InvalidArgumentError);
      await assert.rejects(c.fetch(1.5), InvalidArgumentError);
      assert.equal(c.hasOpenResult, true);
      assert.equal((await c.fetch()).rows.length, 200);
      await c.closeResult();
    });

    it('B6: execute rejects a negative fetch size', async () => {
      await assert.rejects(c.execute('SELECT 1 AS one', [], -1), InvalidArgumentError);
    });

    it('B7: closing an open result releases it and the connection is usable at once', async () => {
      await c.execute(series(5), [], 2);
      await c.closeResult();
      assert.equal(c.hasOpenResult, false);
      assert.deepEqual(str(rowsOf(await c.execute('SELECT 1 AS one')).rows), [['1']]);
    });

    it('B8: closing when nothing is open does nothing', async () => {
      await c.closeResult();
      await c.closeResult();
    });

    it('B9: a fetch and a close made together run in order', async () => {
      await c.execute(series(5), [], 1);
      const [f, , g] = await Promise.allSettled([c.fetch(2), c.closeResult(), c.fetch(2)]);
      assert.equal(f.status, 'fulfilled');
      assert.deepEqual(str((f as PromiseFulfilledResult<{ rows: unknown[][] }>).value.rows), [['2'], ['3']]);
      assert.equal(g.status, 'rejected');
      assert.ok((g as PromiseRejectedResult).reason instanceof NoOpenResultError);
    });

    it('B10: an error while reading drops that chunk, closes the result and keeps the connection usable', async () => {
      let sql: string;
      let code: string;
      if (d.name === 'postgres') {
        sql = 'SELECT 10 / (5 - g) AS v FROM generate_series(1, 10) g';
        code = '22012';
      } else if (d.name === 'mysql') {
        // One row in 100000 is not JSON; the error comes after the first chunk with overwhelming likelihood.
        sql = `WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<1000)
          SELECT JSON_EXTRACT(IF(a.n = 1000 AND b.n = 100, 'not json', '{"a":1}'), '$.a') AS v FROM t a, t b WHERE b.n <= 100`;
        code = 'ER_INVALID_JSON_TEXT_IN_PARAM';
      } else {
        await c.query('CREATE TABLE q_e (v INTEGER)');
        await c.query('INSERT INTO q_e VALUES (1), (2), (-9223372036854775808), (4)');
        sql = 'SELECT abs(v) AS a FROM q_e';
        code = 'ERR_SQLITE_ERROR';
      }
      const r = rowsOf(await c.execute(sql, [], 1));
      assert.equal(r.done, false);
      await rejectsCode(c.fetch(200000), code);
      assert.equal(c.hasOpenResult, false);
      await assert.rejects(c.fetch(), NoOpenResultError);
      assert.deepEqual(str(rowsOf(await c.execute('SELECT 1 AS one')).rows), [['1']]);
      if (d.name === 'sqlite') await c.query('DROP TABLE q_e');
    });

    it('C7: an open result is closed even when the next statement fails', async () => {
      await c.execute(series(5), [], 2);
      await assert.rejects(c.execute('SELEC 1'));
      assert.equal(c.hasOpenResult, false);
      await assert.rejects(c.fetch(), NoOpenResultError);
    });

    it('C8: a result that is done needs no close', async () => {
      await c.execute(series(2), [], 5);
      assert.deepEqual(str(rowsOf(await c.execute('SELECT 1 AS one')).rows), [['1']]);
    });

    it('C9: a result on one connection is not affected by a statement on another', async () => {
      const other = await d.open();
      try {
        await c.execute(series(5), [], 2);
        await other.execute('SELECT 1 AS one');
        assert.deepEqual(str((await c.fetch(3)).rows), [['3'], ['4'], ['5']]);
      } finally {
        await other.close();
      }
    });

    it('C10: statements made together run in order; the second closes the first result', async () => {
      const [a, b] = await Promise.all([c.execute(series(5), [], 2), c.execute('SELECT 2 AS two')]);
      assert.deepEqual(str(rowsOf(a).rows), [['1'], ['2']]);
      assert.deepEqual(str(rowsOf(b).rows), [['2']]);
      await assert.rejects(c.fetch(), NoOpenResultError);
    });

    it('D4: closing a connection with an open result closes it first', async () => {
      const other = await d.open();
      await other.execute(series(5), [], 2);
      await other.close();
      assert.equal(other.closed, true);
    });
  });
}

const sqlite: Dialect = {
  name: 'sqlite',
  open: () => ConnectionFactory.connect(connectionConfig().driver('sqlite').file(join(dir, 'q.db')).build(), {}),
  param: () => '?',
};
statements(sqlite);

const pg = server('PG');
const pgOpen = pg && (() => ConnectionFactory.connect(testServerConfig('postgres', pg), { password: pg.password }));
if (pgOpen) statements({ name: 'postgres', open: pgOpen, param: (i) => `$${i}` });
else it.skip('postgres statements (set BINDB_TEST_PG and BINDB_TEST_PG_USER)');

const my = server('MYSQL');
const myOpen = my && (() => ConnectionFactory.connect(testServerConfig('mysql', my), { password: my.password }));
if (myOpen) statements({ name: 'mysql', open: myOpen, param: () => '?' });
else it.skip('mysql statements (set BINDB_TEST_MYSQL and BINDB_TEST_MYSQL_USER)');

describe('sqlite C6, C9b', () => {
  it('C6: a new statement closes the open iterator, so it can change the rows being read', async () => {
    const c = await sqlite.open();
    try {
      await c.query('CREATE TABLE q_c6 (id INT)');
      await c.query('INSERT INTO q_c6 VALUES (1), (2), (3)');
      await c.execute('SELECT id FROM q_c6', [], 1);
      assert.deepEqual(await c.execute('UPDATE q_c6 SET id = id + 10'), { kind: 'update', affectedRows: 3, reconnected: false, transaction: 'none', transactionLost: false });
      await assert.rejects(c.fetch(), NoOpenResultError);
      await c.query('DROP TABLE q_c6');
    } finally {
      await c.close();
    }
  });

  it('C9b: a write on another connection waits up to 5000 ms for an open reader, then fails with SQLITE_BUSY', { timeout: 15000 }, async () => {
    const a = await sqlite.open();
    const b = await sqlite.open();
    try {
      await a.query('CREATE TABLE q_c9b (id INT)');
      await a.query('INSERT INTO q_c9b VALUES (1), (2), (3)');
      await a.execute('SELECT id FROM q_c9b', [], 1);
      const t0 = Date.now();
      await assert.rejects(b.execute('INSERT INTO q_c9b VALUES (4)'), (e: { errcode?: number }) => e.errcode === 5);
      const waited = Date.now() - t0;
      assert.ok(waited >= 4500, `waited ${waited} ms`);
      await a.closeResult();
      await b.execute('DROP TABLE q_c9b');
    } finally {
      await a.close();
      await b.close();
    }
  });
});

if (pgOpen) {
  describe('postgres A17 user-defined type', () => {
    it('reports the name of a type that existed when the connection opened', async () => {
      const setup = await pgOpen();
      await setup.query('DROP TYPE IF EXISTS q_mood');
      await setup.query("CREATE TYPE q_mood AS ENUM ('ok')");
      const c = await pgOpen();
      try {
        const r = rowsOf(await c.execute("SELECT 'ok'::q_mood AS m"));
        assert.deepEqual(r.columns, [{ name: 'm', type: 'q_mood' }]);
      } finally {
        await c.close();
        await setup.query('DROP TYPE q_mood');
        await setup.close();
      }
    });
  });
}

if (pgOpen) {
  describe('postgres I6', () => {
    const pidOf = async (c: Connection) => rowsOf(await c.execute('SELECT pg_backend_pid()')).rows[0][0];
    const terminate = async (c: Connection) => {
      const watch = await pgOpen();
      try {
        await watch.execute('SELECT pg_terminate_backend($1)', [await pidOf(c)]);
      } finally {
        await watch.close();
      }
      await new Promise((r) => setTimeout(r, 300));
    };

    it('the server ending an idle connection does not end the process; the next statement fails', async () => {
      const c = await pgOpen();
      try {
        await terminate(c);
        await assert.rejects(c.execute('SELECT 1'), /not queryable/);
      } finally {
        await c.close();
      }
    });

    it('a connection lost with a result open: closing the result and the next statement do not wait forever', { timeout: 10000 }, async () => {
      const c = await pgOpen();
      try {
        const pid = await pidOf(c);
        await c.execute(series(5), [], 2);
        const watch = await pgOpen();
        await watch.execute('SELECT pg_terminate_backend($1)', [pid]);
        await watch.close();
        await new Promise((r) => setTimeout(r, 300));
        await assert.rejects(c.execute('SELECT 1'), /not queryable/);
        assert.equal(c.hasOpenResult, false);
      } finally {
        await c.close();
      }
    });
  });
}

if (myOpen) {
  describe('mysql C2, C3, C4, C5', () => {
    const big = 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<1000) SELECT a.n, b.n FROM t a, t b';
    const threadId = async (c: Connection) => String(rowsOf(await c.execute('SELECT CONNECTION_ID() AS id')).rows[0][0]);
    /** Error numbers of the statements the thread has finished (performance_schema statement history). */
    const errnos = async (watch: Connection, id: string) =>
      rowsOf(await watch.execute(
        `SELECT h.MYSQL_ERRNO FROM performance_schema.events_statements_history h
           JOIN performance_schema.threads t ON t.THREAD_ID = h.THREAD_ID WHERE t.PROCESSLIST_ID = ? ORDER BY h.EVENT_ID`,
        [id],
      )).rows.map((r) => String(r[0]));
    const viaRelay = async (relay: { port: number }) =>
      ConnectionFactory.connect(testServerConfig('mysql', my!, { port: relay.port }), { password: my!.password });

    it('C2: a result the server is still sending is ended with KILL QUERY on the same connection', async () => {
      const c = await myOpen();
      const watch = await myOpen();
      try {
        const id = await threadId(c);
        assert.equal(rowsOf(await c.execute(big, [], 2)).done, false);
        const r = rowsOf(await c.execute('SELECT 7 AS x'));
        assert.deepEqual(r.rows, [['7']]);
        assert.equal(r.reconnected, false);
        assert.equal(await threadId(c), id);
        // 1317 = ER_QUERY_INTERRUPTED: the statement was killed, not read to its end.
        assert.ok((await errnos(watch, id)).includes('1317'));
      } finally {
        await c.close();
        await watch.close();
      }
    });

    it('A4: an open result is not read ahead; the server is still sending while it waits for fetch', async () => {
      const c = await myOpen();
      const watch = await myOpen();
      try {
        const id = await threadId(c);
        const before = (await errnos(watch, id)).length;
        await c.execute(big, [], 2);
        await new Promise((r) => setTimeout(r, 1500));
        // Read to the end, the statement would be in the finished history by now.
        assert.equal((await errnos(watch, id)).length, before);
      } finally {
        await c.close();
        await watch.close();
      }
    });

    it('I6: the server ending an idle connection does not end the process; the next statement fails', async () => {
      const c = await myOpen();
      const watch = await myOpen();
      try {
        await watch.execute(`KILL CONNECTION ${await threadId(c)}`);
        await new Promise((r) => setTimeout(r, 500));
        await assert.rejects(c.execute('SELECT 1'));
      } finally {
        await c.close().catch(() => undefined);
        await watch.close();
      }
    });

    it('I6: a connection lost with a result open: the next statement does not wait forever', { timeout: 40000 }, async () => {
      const c = await myOpen();
      const watch = await myOpen();
      try {
        const id = await threadId(c);
        await c.execute(big, [], 2);
        await watch.execute(`KILL CONNECTION ${id}`);
        await new Promise((r) => setTimeout(r, 500));
        const t0 = Date.now();
        await c.execute('SELECT 1').catch(() => undefined);
        assert.equal(c.hasOpenResult, false);
        assert.ok(Date.now() - t0 < 30000);
      } finally {
        await c.close().catch(() => undefined);
        await watch.close();
      }
    });

    it('C4: when the short connection cannot open, the connection is opened again and the next result says so', async () => {
      const relay = await tcpRelay(my!.host, my!.port);
      const c = await viaRelay(relay);
      try {
        const id = await threadId(c);
        relay.refuse.add(1); // the short connection for KILL QUERY
        await c.execute(big, [], 2);
        const r = rowsOf(await c.execute('SELECT 7 AS x'));
        assert.deepEqual(r.rows, [['7']]);
        assert.equal(r.reconnected, true);
        assert.notEqual(await threadId(c), id);
        assert.equal(rowsOf(await c.execute('SELECT 8 AS y')).reconnected, false);
      } finally {
        await c.close();
        await relay.close();
      }
    });

    it('C5b: when opening again fails too, that call fails, and the next call opens the connection again', async () => {
      const relay = await tcpRelay(my!.host, my!.port);
      const c = await viaRelay(relay);
      try {
        const id = await threadId(c);
        relay.refuse.add(1); // the short connection for KILL QUERY
        relay.refuse.add(2); // opening the connection again
        await c.execute(big, [], 2);
        await assert.rejects(c.execute('SELECT 7 AS x'));
        assert.equal(c.closed, false);
        const r = rowsOf(await c.execute('SELECT 8 AS y'));
        assert.deepEqual(r.rows, [['8']]);
        assert.equal(r.reconnected, true);
        assert.notEqual(await threadId(c), id);
      } finally {
        await c.close();
        await relay.close();
      }
    });

    it('C5b: a connection whose opening again failed still closes', async () => {
      const relay = await tcpRelay(my!.host, my!.port);
      const c = await viaRelay(relay);
      try {
        relay.refuse.add(1);
        relay.refuse.add(2);
        await c.execute(big, [], 2);
        await assert.rejects(c.execute('SELECT 7 AS x'));
        await c.close();
        assert.equal(c.closed, true);
      } finally {
        await relay.close();
      }
    });

    it('C5: when the rest is not read within 20 s, the connection is opened again', { timeout: 40000 }, async () => {
      const relay = await tcpRelay(my!.host, my!.port);
      const c = await viaRelay(relay);
      try {
        const id = await threadId(c);
        await c.execute(big, [], 2);
        relay.stall(0); // the server's bytes never reach the client again
        const t0 = Date.now();
        const r = rowsOf(await c.execute('SELECT 7 AS x'));
        const waited = Date.now() - t0;
        assert.ok(waited >= 20000 && waited < 30000, `waited ${waited} ms`);
        assert.deepEqual(r.rows, [['7']]);
        assert.equal(r.reconnected, true);
        assert.notEqual(await threadId(c), id);
      } finally {
        await c.close();
        await relay.close();
      }
    });

    it('C3: a result the server has finished sending closes the same way', async () => {
      const c = await myOpen();
      try {
        const id = await threadId(c);
        await c.execute(series(5), [], 2);
        await c.closeResult();
        assert.equal(await threadId(c), id);
      } finally {
        await c.close();
      }
    });
  });
}
