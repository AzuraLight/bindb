import { DatabaseSync } from 'node:sqlite';
import type { FileConfig } from '../config';
import type { Connector } from '../types';
import { wrapConnection } from './connection';

/**
 * SQLite connector (the built-in `node:sqlite` module).
 *
 * @remarks Every `DatabaseSync` call is synchronous and blocks its process while it runs,
 * so this connector is meant to run inside the per-data-source driver process, not the extension host.
 * It takes no secrets.
 */
export const sqliteConnector: Connector<FileConfig> = {
  async connect(cfg) {
    const db = new DatabaseSync(cfg.file);
    const serverVersion = String((db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v);
    return wrapConnection(
      'sqlite',
      serverVersion,
      async (sql, params) => {
        const stmt = db.prepare(sql);
        const columns = stmt.columns().map((c) => c.name);
        const rows = stmt.all(...((params ?? []) as never[])) as Record<string, unknown>[];
        return { columns, rows };
      },
      () => db.close(),
    );
  },
};
