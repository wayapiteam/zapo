---
'@wayapiteam/zapo-store-sqlite': minor
---

Add `exportSqliteSession` and `importSqliteSession` to copy one session between SQLite files by
`session_id`. The export reads the 16 transferable tables in a single transaction into a
JSON-safe snapshot and never modifies the source. The import validates the snapshot, runs the
needed migrations, and writes in one transaction that rolls back entirely on failure. An existing
session at the destination is refused with `WaSqliteSessionConflictError` unless `overwrite: true`.
Retry, mailbox and chat-metadata tables are never transferred, and a table added upstream must be
classified in `TRANSFER_POLICY` before the package typechecks. The snapshot carries private keys
in clear text: stop the source first, and encrypt and authenticate the snapshot in transit.
