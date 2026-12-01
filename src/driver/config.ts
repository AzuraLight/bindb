/** Database kinds BindB can connect to. */
export type DriverId = 'postgres' | 'mysql' | 'sqlite';

/** Config for a database reached over the network. */
export type ServerConfig = {
  readonly driver: 'postgres' | 'mysql';
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
};

/** Config for a file-based database. */
export type FileConfig = {
  readonly driver: 'sqlite';
  /** Path to the database file. */
  readonly file: string;
};

/** Stored connection config. Holds no secrets. */
export type ConnectionConfig = ServerConfig | FileConfig;

/**
 * Secrets passed in at connect time.
 *
 * @remarks The driver layer knows no other layer, so it declares its own type and takes plain values,
 * like JDBC's `Driver.connect(url, Properties)`. The security layer's `Credentials` has the same shape.
 */
export type DriverSecrets = {
  readonly password?: string;
};

const DEFAULT_PORT: Record<ServerConfig['driver'], number> = { postgres: 5432, mysql: 3306 };

/** Thrown by {@link ConnectionConfigBuilder.build} when the config is invalid. */
export class ConfigError extends Error {}

/**
 * Builds a {@link ConnectionConfig}.
 *
 * @remarks Like JPA's `PersistenceConfiguration`, the config is assembled first and
 * the actual connection is opened by `ConnectionFactory`.
 *
 * @example
 * ```ts
 * const config = connectionConfig().driver('postgres').host('127.0.0.1').database('app').user('me').build();
 * ```
 */
export class ConnectionConfigBuilder {
  private _driver?: DriverId;
  private _host?: string;
  private _port?: number;
  private _database?: string;
  private _user?: string;
  private _file?: string;

  /** Sets the database kind. Required. */
  driver(id: DriverId): this { this._driver = id; return this; }
  /** Sets the server host. Required for server databases. */
  host(host: string): this { this._host = host; return this; }
  /** Sets the server port. Defaults to 5432 (PostgreSQL) or 3306 (MySQL). */
  port(port: number): this { this._port = port; return this; }
  /** Sets the database name. Required for server databases. */
  database(name: string): this { this._database = name; return this; }
  /** Sets the user name. Required for server databases. */
  user(name: string): this { this._user = name; return this; }
  /** Sets the database file path. Required for SQLite. */
  file(path: string): this { this._file = path; return this; }

  /**
   * Validates the collected values and returns a frozen config.
   *
   * @throws {@link ConfigError} If a required value is missing, the port is not an integer in 1..65535,
   * or a value that does not apply to the database kind is set.
   */
  build(): ConnectionConfig {
    const driver = this._driver;
    if (!driver) throw new ConfigError('driver is required');

    if (driver === 'sqlite') {
      if (!this._file) throw new ConfigError('sqlite: file is required');
      for (const [k, v] of Object.entries({ host: this._host, port: this._port, database: this._database, user: this._user })) {
        if (v !== undefined) throw new ConfigError(`sqlite: ${k} is not used`);
      }
      return Object.freeze({ driver, file: this._file });
    }

    if (this._file !== undefined) throw new ConfigError(`${driver}: file is not used`);
    const host = this._host;
    if (!host) throw new ConfigError(`${driver}: host is required`);
    const port = this._port ?? DEFAULT_PORT[driver];
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${driver}: port must be an integer in 1..65535`);
    if (!this._database) throw new ConfigError(`${driver}: database is required`);
    if (!this._user) throw new ConfigError(`${driver}: user is required`);
    return Object.freeze({ driver, host, port, database: this._database, user: this._user });
  }
}

/** Starts a new {@link ConnectionConfigBuilder}. */
export const connectionConfig = (): ConnectionConfigBuilder => new ConnectionConfigBuilder();
