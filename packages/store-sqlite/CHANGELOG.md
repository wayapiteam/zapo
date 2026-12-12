# @wayapiteam/zapo-store-sqlite

## 1.4.0

### Minor Changes

- 40a85a8: Add `exportSqliteSession` and `importSqliteSession` to copy one session between SQLite files by
  `session_id`. The export reads the 16 transferable tables in a single transaction into a
  JSON-safe snapshot and never modifies the source. The import validates the snapshot, runs the
  needed migrations, and writes in one transaction that rolls back entirely on failure. An existing
  session at the destination is refused with `WaSqliteSessionConflictError` unless `overwrite: true`.
  Retry, mailbox and chat-metadata tables are never transferred, and a table added upstream must be
  classified in `TRANSFER_POLICY` before the package typechecks. The snapshot carries private keys
  in clear text: stop the source first, and encrypt and authenticate the snapshot in transit.

### Patch Changes

- 131226c: Persist the existing auth `loginCounter` across store reloads. SQL providers add a nullable
  counter column without rebuilding credential tables or rewriting stored keys. Legacy records
  keep the core's existing fallback until the next successful login.

    MySQL can resume the counter migration when its compatible column was committed before
    the migration marker; incompatible preexisting columns still reject initialization.

## 1.3.0

### Minor Changes

- 9d5ce71: Add a `node` driver backed by the runtime's built-in `node:sqlite` module, and make `better-sqlite3` an optional peer dependency.

    The store no longer needs a native addon: `node:sqlite` ships with Node 22.13+ and Bun 1.4+, so platforms that cannot build `better-sqlite3` (Termux, musl without prebuilds, locked-down CI) can now use SQLite persistence. `driver: 'auto'` keeps preferring `bun:sqlite` under Bun and `better-sqlite3` on Node, and falls back to `node` only when the addon is not installed - behavior for existing installs is unchanged.

    The on-disk format is identical across drivers, so an existing database can be opened with any of them without migrating.

## 1.2.0

### Minor Changes

- 471ca18: Persist the contact's username handle. `WaStoredContactRecord` gained an
  optional `username` field, and every backend now reads and writes it: SQL
  providers add a `username` column through a new migration (`0020` on sqlite,
  `0021` on postgres and mysql), redis adds a hash field, and mongo adds a
  document field. The handle feeds the username-addressed blocklist and
  privacy-list identifiers.

## 1.1.0

### Minor Changes

- Add the `chatMetadata` cache backend, the domain the core now uses to resolve
  the per-chat disappearing settings on the send path. The store is registered in
  the backend factory and goes through the same lifecycle as its sibling cache
  domains: the MySQL and PostgreSQL cleanup pollers prune it (those backends have
  no server-side TTL), the Mongo lookup filters on `expires_at` instead of
  trusting the asynchronous sweep, the PostgreSQL expiry index is created with the
  table prefix so two stores cannot share one index, `deleteChatMetadata` and
  `cleanupExpired` return the affected row count their contract promises, and
  `chat_metadata_cache` is reachable through the SQLite `tableNames` override map.

    The domain only exists from core 1.7.0, so the `zapo-js` peer range moves to
    `^1.7.0`.

### Patch Changes

- Persist `ephemeralSettingTimestamp` on the thread record, so an outgoing
  ephemeral message can carry the timestamp the peer expects instead of leaving
  the recipient warned that the message will not disappear. SQLite gets migration
  `0017_mailbox_threads_ephemeral_setting_timestamp`; the other backends widen the
  thread row in place.

## 1.0.2

### Patch Changes

- perf(store): write only the index/value delta in setCollectionStates

    Diff against the persisted state and write only the delta (upsert
    changed/new entries, delete removed ones, leave unchanged rows untouched)
    instead of rewriting the entire index_value set on every change.

## 1.0.1

### Patch Changes

- Stop `getOrGenPreKeys` from spinning when generated pre-key ids collide with already-stored ids.

## 1.0.0

### Major Changes

- Align with the `zapo-js` 1.0.0 stable release. Now requires `zapo-js@^1.0.0`.

## 0.3.0

### Minor Changes

- Split `WaSignalStore` into focused providers: `signal`, `preKey`, `session`, `identity`,
  and `messageSecret` stores (breaking for custom backends). Adds new migrations for the
  split tables.
- Harden backend with TTL validation, bounds checks, chunked deletes, and lifecycle fixes.

## 0.2.0

### Minor Changes

- feat: add monorepo structure with optional store packages for SQLite, MySQL, PostgreSQL, Redis, and MongoDB
