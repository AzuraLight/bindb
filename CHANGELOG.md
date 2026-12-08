# Changelog

## Unreleased

BindB is being redesigned from scratch. The 0.1.0 features below are not in the current code yet.

### Added

- **Statement execution in the driver process**: run one statement on a connection, read its rows in chunks
  (200 by default) and close the result. Rows are arrays (columns with the same name are kept), and each column
  has a name and a type name. A new statement closes a result that is still open.
- **Values as the database sends them**: big integers and decimals as strings on PostgreSQL and MySQL, and as
  `bigint` on SQLite; dates and times as the server's text.
- **Cancelling** a statement after it ran closes the result it opened.
- **MySQL results that are not fully read** are stopped with `KILL QUERY` from a short second connection. If that
  is not possible, the connection is opened again and the next result says so; if opening fails, that call fails
  and the next call tries again.
- **A connection the server ends** (PostgreSQL or MySQL) no longer ends the driver process; the next call on it
  fails.

### Changed

- **Five-layer architecture**: ui, connectivity, language, security and driver. Calls go downward only,
  checked by a test.
- **Drivers run in a separate process**, one per data source, like DataGrip's separate JVM for JDBC drivers.
  The extension talks to it with vscode-jsonrpc over IPC.
- **JDBC-style connections**: a connection config builder and a connection factory, with drivers for
  PostgreSQL (`pg`), MySQL (`mysql2`) and SQLite (built-in `node:sqlite`). Secrets are kept out of the config.
- **Minimum VS Code is now 1.103** (Node 22.17 runtime; BindB uses `node:sqlite` APIs added in Node 22.16).

### Removed

- The explorer, the result grid and completion from 0.1.0. They will be rebuilt on the new architecture.
- H2 support from 0.1.0.

## 0.1.0

First preview release.

### Added

- **Connections** for PostgreSQL, MySQL/MariaDB, SQLite and H2. Definitions live in the
  `bindb.connections` setting; passwords are stored in the OS keychain.
- **H2 support** through H2's built-in PostgreSQL protocol server — connect to a running
  `org.h2.tools.Server -pg`, or pick a `.mv.db` file and BindB starts the server for you
  (requires `java` and `bindb.h2.jarPath`).
- **Database Explorer** in the activity bar: connections → schemas → tables/views → columns.
  Click a table to open its data.
- **Run statement at cursor** with `Cmd/Ctrl+Enter` or the `▶ Run` CodeLens. A selection runs as-is.
- **Result grid** with virtual scrolling that pages rows in as you scroll, VS Code theme colors,
  and cell copy.
- **Schema-aware completion**: tables after `FROM`/`JOIN`, columns of the tables and aliases in
  the statement, `schema.` / `alias.` lookups, and `INSERT INTO t (…)` column lists.
- **Per-file connection** via a `-- @conn: <name>` comment, shown and changed from the status bar.
- **Read-only connections** that refuse statements which modify data.
