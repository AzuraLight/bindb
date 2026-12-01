import type { ConnectionConfig, DriverId, DriverSecrets } from './config';
import type { Connection, Connector } from './types';
import { postgresConnector } from './drivers/postgres';
import { mysqlConnector } from './drivers/mysql';
import { sqliteConnector } from './drivers/sqlite';

export * from './types';

const connectors: { [D in DriverId]: Connector<Extract<ConnectionConfig, { driver: D }>> } = {
  postgres: postgresConnector,
  mysql: mysqlConnector,
  sqlite: sqliteConnector,
};

/**
 * Opens real connections, picking the connector that matches the config's database kind.
 *
 * @remarks Plays the role of JPA's `EntityManagerFactory`. Build the config first with `ConnectionConfigBuilder`.
 */
export const ConnectionFactory = {
  /**
   * Opens a connection.
   *
   * @param config - Connection config.
   * @param credentials - Secrets (unused by SQLite).
   * @returns The open connection, or a rejected promise if the config names an unknown driver.
   */
  connect(config: ConnectionConfig, credentials: DriverSecrets = {}): Promise<Connection> {
    const connector = connectors[config.driver] as Connector | undefined;
    if (!connector) return Promise.reject(new Error(`unknown driver: ${String(config.driver)}`));
    return connector.connect(config, credentials);
  },
};
