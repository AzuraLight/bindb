# BindB — Database IDE

A DataGrip-style database IDE for VS Code, for **PostgreSQL**, **MySQL** and **SQLite**.

> **Being redesigned.** BindB is being rebuilt from scratch. The 0.1.0 preview features (explorer, result grid,
> completion) are not in the current code yet; they will be rebuilt on the new architecture.
> 0.1.0's H2 support is not part of the current plan. Nothing is published to a marketplace until 1.0.0.

## Architecture

The extension is split into five layers. Calls go downward only, and `test/layers.test.ts` enforces it.

| Layer | Folder | Role | May call |
|---|---|---|---|
| ui | `src/ui` | Explorer tree, SQL editor integration, result grid | connectivity, language, security |
| connectivity | `src/connectivity` | Data source runtime, driver process supervision, sessions, query execution, transactions, cursors, keep-alive, metadata | driver, security, language |
| language | `src/language` | SQL dialects, statement splitting, completion | — |
| security | `src/security` | Connection list and credentials | — |
| driver | `src/driver` | JDBC-style connection config, factory and database drivers; the driver process | — |

### Driver process

Like DataGrip runs JDBC drivers in a separate JVM, BindB runs database drivers in a separate Node process,
**one per data source**, started on first connect. A driver crash, leak or blocking call cannot take the
extension host down, and a blocked synchronous query (SQLite) can be ended by killing that process.

- The extension forks `src/driver/process/main.ts` with VS Code's own runtime (`ELECTRON_RUN_AS_NODE=1`).
- The two sides talk [vscode-jsonrpc](https://www.npmjs.com/package/vscode-jsonrpc) over IPC with advanced
  serialization, so `bigint`, `Date` and binary values arrive intact.
- `DriverHost` (`src/connectivity/driverHost.ts`) handles start, requests with cancellation, clean stop with a
  force-kill timeout, crash reporting, and the child exits by itself if the extension goes away.

### Drivers

| Database | Library |
|---|---|
| PostgreSQL | [pg](https://www.npmjs.com/package/pg) |
| MySQL | [mysql2](https://www.npmjs.com/package/mysql2) |
| SQLite | Node's built-in `node:sqlite` |

Connection settings are built with `ConnectionConfigBuilder` and opened with `ConnectionFactory`. Secrets are
passed separately and are never part of the stored config.

## Requirements

- VS Code 1.103 or later (BindB uses `node:sqlite` APIs added in Node 22.16; VS Code 1.103 ships Node 22.17).

## Development

```sh
npm install
npx tsc --noEmit -p .     # type check
npm test                  # unit tests
```

### Tests against real databases

Tests that need a PostgreSQL or MySQL server run only when these variables are set; otherwise they are skipped.
SQLite tests always run on a temporary file. The database name is always `bindb_test`.

| Variable | Example |
|---|---|
| `BINDB_TEST_PG` | `127.0.0.1:5432` |
| `BINDB_TEST_PG_USER` / `BINDB_TEST_PG_PASSWORD` | user and (optional) password |
| `BINDB_TEST_MYSQL` | `127.0.0.1:3306` |
| `BINDB_TEST_MYSQL_USER` / `BINDB_TEST_MYSQL_PASSWORD` | user and (optional) password |

```sh
BINDB_TEST_PG=127.0.0.1:5432 BINDB_TEST_PG_USER=bindb_test \
BINDB_TEST_MYSQL=127.0.0.1:3306 BINDB_TEST_MYSQL_USER=bindb_test BINDB_TEST_MYSQL_PASSWORD=… \
node --import tsx --test test/*.test.ts
```

## Privacy

BindB connects only to the databases you configure. It sends no telemetry.

## License

[MIT](LICENSE). Bundled open-source components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
