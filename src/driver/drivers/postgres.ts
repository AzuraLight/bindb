import pg from 'pg';
import type { ServerConfig } from '../config';
import type { Connector } from '../types';
import { readOrClose, wrapConnection } from './connection';

/** PostgreSQL connector (the `pg` library). */
export const postgresConnector: Connector<ServerConfig & { driver: 'postgres' }> = {
  async connect(cfg, credentials) {
    const client = new pg.Client({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: credentials.password });
    await client.connect();
    const serverVersion = await readOrClose(
      async () => (await client.query<{ server_version: string }>('SHOW server_version')).rows[0].server_version,
      () => client.end(),
    );
    return wrapConnection(
      'postgres',
      serverVersion,
      async (sql, params) => {
        const r = await client.query(sql, params);
        return { columns: (r.fields ?? []).map((f) => f.name), rows: r.rows ?? [] };
      },
      () => client.end(),
    );
  },
};
