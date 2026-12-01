import mysql from 'mysql2/promise';
import type { ServerConfig } from '../config';
import type { Connector } from '../types';
import { readOrClose, wrapConnection } from './connection';

/**
 * MySQL connector (the `mysql2` library).
 *
 * @remarks For statements other than SELECT, `mysql2` returns a `ResultSetHeader` instead of a row array;
 * those are reported as an empty result.
 */
export const mysqlConnector: Connector<ServerConfig & { driver: 'mysql' }> = {
  async connect(cfg, credentials) {
    const client = await mysql.createConnection({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: credentials.password });
    const serverVersion = await readOrClose(
      async () => String((await client.query<mysql.RowDataPacket[]>('SELECT VERSION() AS v'))[0][0].v),
      () => client.end(),
    );
    return wrapConnection(
      'mysql',
      serverVersion,
      async (sql, params) => {
        const [rows, fields] = await client.query(sql, params);
        return Array.isArray(rows)
          ? { columns: (fields ?? []).map((f) => f.name), rows: rows as Record<string, unknown>[] }
          : { columns: [], rows: [] };
      },
      () => client.end(),
    );
  },
};
