// Checks the config builder → factory connection structure against real databases.
// Real-server tests run only when the environment variables are set. The database name is always bindb_test.
//   BINDB_TEST_PG=host:port      BINDB_TEST_PG_USER      BINDB_TEST_PG_PASSWORD (optional)
//   BINDB_TEST_MYSQL=host:port   BINDB_TEST_MYSQL_USER   BINDB_TEST_MYSQL_PASSWORD (optional)
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectionConfig, ConfigError, type ConnectionConfig } from '../src/driver/config';
import { ConnectionFactory, ConnectionClosedError, type Connection } from '../src/driver/factory';

const DB = 'bindb_test';

function server(prefix: 'PG' | 'MYSQL') {
  const at = process.env[`BINDB_TEST_${prefix}`];
  const user = process.env[`BINDB_TEST_${prefix}_USER`];
  if (!at || !user) return undefined;
  const i = at.lastIndexOf(':');
  return { host: at.slice(0, i), port: Number(at.slice(i + 1)), user, password: process.env[`BINDB_TEST_${prefix}_PASSWORD`] };
}

// Passes the config (stored) and the password (from the keychain) separately
function openServer(driver: 'postgres' | 'mysql', s: NonNullable<ReturnType<typeof server>>, over: { database?: string; password?: string; port?: number } = {}): Promise<Connection> {
  const config: ConnectionConfig = connectionConfig().driver(driver).host(s.host).port(over.port ?? s.port).database(over.database ?? DB).user(s.user).build();
  return ConnectionFactory.connect(config, { password: over.password ?? s.password });
}

describe('ConnectionConfigBuilder', () => {
  it('rejects a missing driver', () => {
    assert.throws(() => connectionConfig().host('h').build(), ConfigError);
  });

  it('builds a frozen server config with the default port', () => {
    const pg = connectionConfig().driver('postgres').host('h').database('d').user('u').build();
    assert.deepEqual(pg, { driver: 'postgres', host: 'h', port: 5432, database: 'd', user: 'u' });
    assert.ok(Object.isFrozen(pg));
    const my = connectionConfig().driver('mysql').host('h').database('d').user('u').build();
    assert.deepEqual(my, { driver: 'mysql', host: 'h', port: 3306, database: 'd', user: 'u' });
    assert.equal('password' in my, false); // the config has no password field
  });

  for (const [name, b] of [
    ['host', () => connectionConfig().driver('postgres').database('d').user('u')],
    ['database', () => connectionConfig().driver('mysql').host('h').user('u')],
    ['user', () => connectionConfig().driver('postgres').host('h').database('d')],
  ] as const) {
    it(`rejects a server config without ${name}`, () => assert.throws(() => b().build(), ConfigError));
  }

  for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
    it(`rejects port ${port}`, () => {
      assert.throws(() => connectionConfig().driver('postgres').host('h').port(port).database('d').user('u').build(), ConfigError);
    });
  }

  it('rejects an empty host', () => {
    assert.throws(() => connectionConfig().driver('postgres').host('').database('d').user('u').build(), ConfigError);
  });

  it('rejects file on a server driver', () => {
    assert.throws(() => connectionConfig().driver('mysql').host('h').database('d').user('u').file('x').build(), ConfigError);
  });

  it('sqlite needs a file and rejects server fields', () => {
    assert.throws(() => connectionConfig().driver('sqlite').build(), ConfigError);
    assert.throws(() => connectionConfig().driver('sqlite').file('a.db').host('h').build(), ConfigError);
    assert.deepEqual(connectionConfig().driver('sqlite').file('a.db').build(), { driver: 'sqlite', file: 'a.db' });
  });
});

// Connection lifecycle checks shared by all three databases
function lifecycle(name: string, open: () => Promise<Connection>, param: string) {
  describe(`${name} lifecycle`, () => {
    let conn: Connection;
    before(async () => { conn = await open(); });
    after(async () => { await conn?.close(); });

    it('reports driver and server version', () => {
      assert.equal(conn.driver, name);
      assert.match(conn.serverVersion, /^\d+\.\d+/);
      assert.equal(conn.closed, false);
    });

    it('runs SELECT 1', async () => {
      const r = await conn.query('SELECT 1 AS one');
      assert.deepEqual(r.columns, ['one']);
      assert.equal(Number(r.rows[0].one), 1);
    });

    it('binds parameters', async () => {
      const r = await conn.query(`SELECT ${param} AS n`, [42]);
      assert.equal(Number(r.rows[0].n), 42);
    });

    it('writes and reads a temporary table', async () => {
      const tmp = name === 'mysql' ? 'CREATE TEMPORARY TABLE' : 'CREATE TEMP TABLE';
      await conn.query(`${tmp} bindb_t (id INT PRIMARY KEY, label VARCHAR(20))`);
      await conn.query("INSERT INTO bindb_t VALUES (1, 'a'), (2, NULL)");
      const r = await conn.query('SELECT id, label FROM bindb_t ORDER BY id');
      assert.deepEqual(r.columns, ['id', 'label']);
      assert.deepEqual(r.rows.map((x) => [Number(x.id), x.label]), [[1, 'a'], [2, null]]);
      const empty = await conn.query('SELECT id FROM bindb_t WHERE id < 0');
      assert.deepEqual(empty.columns, ['id']);
      assert.deepEqual(empty.rows, []);
      await conn.query('DROP TABLE bindb_t');
    });

    it('rejects bad SQL and stays usable', async () => {
      await assert.rejects(conn.query('SELEC 1'));
      const r = await conn.query('SELECT 2 AS two');
      assert.equal(Number(r.rows[0].two), 2);
    });

    it('closes once, then refuses queries', async () => {
      const c = await open();
      await c.close();
      assert.equal(c.closed, true);
      await c.close(); // closing twice is not an error
      await assert.rejects(c.query('SELECT 1'), ConnectionClosedError);
    });
  });
}

const pgAt = server('PG');
describe('PostgreSQL (real server)', { skip: !pgAt && 'set BINDB_TEST_PG and BINDB_TEST_PG_USER' }, () => {
  if (!pgAt) return;
  lifecycle('postgres', () => openServer('postgres', pgAt), '$1::int');

  it('connects to bindb_test', async () => {
    const c = await openServer('postgres', pgAt);
    try {
      const r = (await c.query('SELECT current_database() AS d, current_user AS u')).rows[0];
      assert.equal(r.d, DB);
      assert.equal(r.u, pgAt.user);
    } finally { await c.close(); }
  });

  it('rejects a database that does not exist', async () => {
    await assert.rejects(openServer('postgres', pgAt, { database: 'bindb_no_such_db' }), /does not exist/);
  });

  it('rejects a port with no server', async () => {
    await assert.rejects(openServer('postgres', pgAt, { port: 1 }));
  });
});

const myAt = server('MYSQL');
describe('MySQL (real server)', { skip: !myAt && 'set BINDB_TEST_MYSQL and BINDB_TEST_MYSQL_USER' }, () => {
  if (!myAt) return;
  lifecycle('mysql', () => openServer('mysql', myAt), '?');

  it('connects to bindb_test', async () => {
    const c = await openServer('mysql', myAt);
    try {
      const r = (await c.query('SELECT DATABASE() AS d, CURRENT_USER() AS u')).rows[0];
      assert.equal(r.d, DB);
      assert.equal(String(r.u).split('@')[0], myAt.user);
    } finally { await c.close(); }
  });

  it('rejects a wrong password', async () => {
    await assert.rejects(openServer('mysql', myAt, { password: 'bindb-wrong-password' }), /Access denied/);
  });

  it('rejects a database that does not exist', async () => {
    // For a restricted account MySQL hides whether the database exists and answers Access denied
    await assert.rejects(openServer('mysql', myAt, { database: 'bindb_no_such_db' }), /Unknown database|Access denied for user .* to database/);
  });

  it('rejects a port with no server', async () => {
    await assert.rejects(openServer('mysql', myAt, { port: 1 }));
  });
});

describe('SQLite (file)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bindb-sqlite-'));
  const file = join(dir, `${DB}.db`);
  after(() => rmSync(dir, { recursive: true, force: true }));

  lifecycle('sqlite', () => ConnectionFactory.connect(connectionConfig().driver('sqlite').file(file).build()), '?');

  it('created the database file', () => {
    assert.ok(existsSync(file));
  });

  it('rejects a file in a directory that does not exist', async () => {
    await assert.rejects(ConnectionFactory.connect(connectionConfig().driver('sqlite').file(join(dir, 'nope', 'x.db')).build()));
  });
});
