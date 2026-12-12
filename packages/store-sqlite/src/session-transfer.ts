import type { WaSqliteConnection } from './connection'
import { ensureSqliteMigrations } from './migrations'
import type { WaSqliteMigrationDomain, WaSqliteTableName } from './types'

/**
 * Classification of every table keyed by `session_id`.
 *
 * `export` tables carry the session identity (credentials, Signal/sender-key/app-state
 * material, tokens and the caches that are cheap to carry along). `exclude` tables hold
 * transient or application-level data that must not travel with a session.
 *
 * The `satisfies` clause is the schema guard: adding a table to {@link WaSqliteTableName}
 * upstream makes this declaration (and therefore `typecheck:all`) fail until the table
 * is classified here, without touching `table-names.ts`.
 */
const TRANSFER_POLICY = {
    auth_credentials: { action: 'export', domain: 'auth' },
    signal_meta: { action: 'export', domain: 'signal' },
    signal_registration: { action: 'export', domain: 'signal' },
    signal_signed_prekey: { action: 'export', domain: 'signal' },
    signal_prekey: { action: 'export', domain: 'signal' },
    signal_session: { action: 'export', domain: 'signal' },
    signal_identity: { action: 'export', domain: 'signal' },
    sender_keys: { action: 'export', domain: 'senderKey' },
    sender_key_distribution: { action: 'export', domain: 'senderKey' },
    appstate_sync_keys: { action: 'export', domain: 'appState' },
    appstate_collection_versions: { action: 'export', domain: 'appState' },
    appstate_collection_index_values: { action: 'export', domain: 'appState' },
    privacy_tokens: { action: 'export', domain: 'privacyToken' },
    message_secrets_cache: { action: 'export', domain: 'messageSecret' },
    group_participants_cache: { action: 'export', domain: 'participants' },
    device_list_cache: { action: 'export', domain: 'deviceList' },
    retry_outbound_messages: { action: 'exclude' },
    retry_inbound_counters: { action: 'exclude' },
    mailbox_messages: { action: 'exclude' },
    mailbox_threads: { action: 'exclude' },
    mailbox_contacts: { action: 'exclude' },
    chat_metadata_cache: { action: 'exclude' }
} as const satisfies Record<
    Exclude<WaSqliteTableName, 'wa_migrations'>,
    | { readonly action: 'export'; readonly domain: WaSqliteMigrationDomain }
    | { readonly action: 'exclude' }
>

type TransferPolicy = typeof TRANSFER_POLICY
type TransferTable = keyof TransferPolicy
type ExportedTable = {
    readonly [Table in TransferTable]: TransferPolicy[Table] extends { readonly action: 'export' }
        ? Table
        : never
}[TransferTable]

const EXPORT_TABLES = (Object.keys(TRANSFER_POLICY) as TransferTable[]).filter(
    (table): table is ExportedTable => TRANSFER_POLICY[table].action === 'export'
)

const SNAPSHOT_SCHEMA_VERSION = 1
// Flat character class: a grouped repetition overflows the regex stack on blobs of a few MiB.
const BASE64_BODY_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
// At most 19 digits and no leading zeros: bounds the work done before `BigInt()` runs.
const INTEGER_PATTERN = /^-?(?:0|[1-9]\d{0,18})$/
const COLUMN_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/**
 * A single SQLite cell in JSON-safe form. `TEXT` is a string, `INTEGER`/`REAL` a finite
 * number, `NULL` is `null`, `BLOB` a base64 marker, and an `INTEGER` beyond `2^53` a
 * decimal-string marker, so a snapshot survives `JSON.stringify`/`JSON.parse` unchanged.
 * Numbers are exported only while exactly representable: an integer-valued number at or
 * beyond `2^53` (an `INTEGER` already rounded by the driver, or a huge `REAL`) is refused.
 */
export type WaSqliteSerializedValue =
    | null
    | number
    | string
    | { readonly $type: 'blob'; readonly base64: string }
    | { readonly $type: 'bigint'; readonly value: string }

type WaSqliteSerializedRow = Readonly<Record<string, WaSqliteSerializedValue>>

/**
 * Copy of every `session_id` row of one session, for the tables classified as
 * transferable. Tables not yet migrated at the source are absent from `tables`.
 */
export interface WaSqliteSessionSnapshot {
    readonly schemaVersion: 1
    readonly sessionId: string
    readonly tables: Readonly<Record<string, readonly WaSqliteSerializedRow[]>>
}

export interface WaSqliteSessionImportOptions {
    /**
     * When `true`, replaces every transferable row of the session already present at the
     * destination (and only that session). Defaults to `false`: an existing session makes
     * the import fail with {@link WaSqliteSessionConflictError} and nothing is modified.
     */
    readonly overwrite?: boolean
}

/** Thrown by {@link importSqliteSession} when the destination already holds the session. */
export class WaSqliteSessionConflictError extends Error {
    public readonly code = 'WA_SQLITE_SESSION_CONFLICT'
    public readonly sessionId: string
    public readonly tables: readonly string[]

    public constructor(sessionId: string, tables: readonly string[]) {
        super(
            `sqlite session "${sessionId}" already exists at the destination (${tables.join(', ')}); pass { overwrite: true } to replace it`
        )
        this.name = 'WaSqliteSessionConflictError'
        this.sessionId = sessionId
        this.tables = tables
    }
}

interface DecodedTable {
    readonly table: ExportedTable
    readonly rows: readonly Readonly<Record<string, unknown>>[]
    /** Column set shared by every row of the table (empty when the table has no rows). */
    readonly columns: readonly string[]
}

interface DecodedSnapshot {
    readonly sessionId: string
    readonly tables: readonly DecodedTable[]
}

function hasOwn(target: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(target, key)
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertSessionId(sessionId: unknown): asserts sessionId is string {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('sqlite session transfer requires a non-empty sessionId')
    }
}

function quoteIdentifier(identifier: string): string {
    return `"${identifier.replace(/"/g, '""')}"`
}

/**
 * Whether the table exists under the name effective on this connection.
 *
 * The connection rewrites canonical table names found anywhere in the SQL text, quoted
 * literals included. The canonical name is therefore embedded in the statement instead of
 * bound as a parameter, so `tableNames` overrides also apply to the `sqlite_master` lookup.
 * `table` always comes from the closed {@link TRANSFER_POLICY} key set.
 */
function tableExists(connection: WaSqliteConnection, table: ExportedTable): boolean {
    return (
        connection.get(
            `SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '${table}'`
        ) !== null
    )
}

function readColumns(connection: WaSqliteConnection, table: ExportedTable): ReadonlySet<string> {
    const columns = new Set<string>()
    for (const row of connection.all<{ readonly name: unknown }>(`PRAGMA table_info(${table})`)) {
        if (typeof row.name === 'string') {
            columns.add(row.name)
        }
    }
    return columns
}

function serializeValue(table: string, column: string, value: unknown): WaSqliteSerializedValue {
    if (value === null || value === undefined) {
        return null
    }
    if (typeof value === 'string') {
        return value
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
            throw new Error(
                `sqlite session export: ${table}.${column} holds a number JSON cannot represent exactly`
            )
        }
        return value
    }
    if (typeof value === 'bigint') {
        return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(value)
            : { $type: 'bigint', value: value.toString() }
    }
    if (value instanceof Uint8Array) {
        return {
            $type: 'blob',
            base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
        }
    }
    throw new Error(`sqlite session export: ${table}.${column} holds an unsupported value type`)
}

function isCanonicalBase64(value: string): boolean {
    return value.length % 4 === 0 && BASE64_BODY_PATTERN.test(value)
}

function deserializeValue(table: string, column: string, value: unknown): unknown {
    if (value === null || typeof value === 'string') {
        return value
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error(`sqlite session snapshot: ${table}.${column} is not a finite number`)
        }
        return value
    }
    if (isRecord(value)) {
        if (
            value.$type === 'blob' &&
            typeof value.base64 === 'string' &&
            Object.keys(value).length === 2
        ) {
            if (!isCanonicalBase64(value.base64)) {
                throw new Error(`sqlite session snapshot: ${table}.${column} has invalid base64`)
            }
            // A zero-length view over a decoded Buffer is bound as NULL by node:sqlite on
            // Node 22/23, losing the empty blob. A standalone empty array binds correctly.
            if (value.base64.length === 0) {
                return new Uint8Array(0)
            }
            const decoded = Buffer.from(value.base64, 'base64')
            return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
        }
        if (
            value.$type === 'bigint' &&
            typeof value.value === 'string' &&
            Object.keys(value).length === 2 &&
            INTEGER_PATTERN.test(value.value)
        ) {
            const parsed = BigInt(value.value)
            if (parsed >= INT64_MIN && parsed <= INT64_MAX) {
                return parsed
            }
        }
    }
    throw new Error(`sqlite session snapshot: ${table}.${column} has an unsupported value`)
}

/**
 * Validates the envelope and decodes every cell. Pure: touches no database, so a bad
 * snapshot is rejected before any migration runs. Every field is read from the input exactly
 * once and the result is a plain copy, so later steps never see a snapshot that changes.
 */
function decodeSnapshot(snapshot: WaSqliteSessionSnapshot): DecodedSnapshot {
    if (!isRecord(snapshot)) {
        throw new Error('sqlite session snapshot must be an object')
    }
    const { schemaVersion, sessionId, tables: serializedTables } = snapshot
    if (schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
        throw new Error('unsupported sqlite session snapshot schemaVersion')
    }
    assertSessionId(sessionId)
    if (!isRecord(serializedTables)) {
        throw new Error('sqlite session snapshot tables must be an object')
    }

    for (const table of Object.keys(serializedTables)) {
        if (!hasOwn(TRANSFER_POLICY, table)) {
            throw new Error(`sqlite session snapshot has unknown table "${table}"`)
        }
        if (TRANSFER_POLICY[table as TransferTable].action !== 'export') {
            throw new Error(`sqlite session snapshot has non-transferable table "${table}"`)
        }
    }

    const tables: DecodedTable[] = []
    let rowCount = 0
    for (const table of EXPORT_TABLES) {
        if (!hasOwn(serializedTables, table)) {
            continue
        }
        const serializedRows: unknown = serializedTables[table]
        if (!Array.isArray(serializedRows)) {
            throw new Error(`sqlite session snapshot table "${table}" must be an array of rows`)
        }
        let columns: readonly string[] = []
        const rows = serializedRows.map((serializedRow: unknown, index: number) => {
            if (!isRecord(serializedRow)) {
                throw new Error(`sqlite session snapshot table "${table}" has a non-object row`)
            }
            const rowColumns = Object.keys(serializedRow)
            if (index === 0) {
                columns = rowColumns
            } else if (
                rowColumns.length !== columns.length ||
                !rowColumns.every((column) => hasOwn(serializedRows[0] as object, column))
            ) {
                // One column set per table also keeps the connection's statement cache bounded.
                throw new Error(
                    `sqlite session snapshot table "${table}" has rows with different columns`
                )
            }
            // No prototype, so a hostile `__proto__` key is just another column name.
            const row: Record<string, unknown> = Object.create(null)
            for (const column of rowColumns) {
                if (column === '__proto__' || !COLUMN_NAME_PATTERN.test(column)) {
                    throw new Error(
                        `sqlite session snapshot table "${table}" has an invalid column name`
                    )
                }
                row[column] = deserializeValue(table, column, serializedRow[column])
            }
            if (row.session_id !== sessionId) {
                throw new Error(
                    `sqlite session snapshot table "${table}" has a row outside session "${sessionId}"`
                )
            }
            return row
        })
        rowCount += rows.length
        tables.push({ table, rows, columns })
    }
    if (rowCount === 0) {
        throw new Error(`sqlite session snapshot has no rows for session "${sessionId}"`)
    }
    return { sessionId, tables }
}

function findConflicts(connection: WaSqliteConnection, sessionId: string): ExportedTable[] {
    return EXPORT_TABLES.filter(
        (table) =>
            tableExists(connection, table) &&
            connection.get(`SELECT 1 AS present FROM ${table} WHERE session_id = ? LIMIT 1`, [
                sessionId
            ]) !== null
    )
}

/**
 * Reads every transferable row of `sessionId` into a JSON-safe snapshot. The source is
 * never modified (copy-only): deleting the origin is the caller's decision.
 *
 * Stop the client that owns the session before exporting. A snapshot taken while it is still
 * running, then resumed elsewhere, leaves two live copies of the same keys whose Signal
 * ratchets diverge. The snapshot holds private keys in clear text: encrypt and authenticate it
 * in transit and at rest, this module does neither.
 *
 * All reads happen in one transaction of the connection, so the snapshot is consistent even
 * with concurrent writers. Tables that do not exist yet at the source (their migration
 * domain was never initialised) are omitted. Table-name overrides of the connection apply.
 *
 * `INTEGER` columns are exported through JS numbers, so a value beyond `2^53` is reported
 * as an error instead of being silently rounded (no zapo column can reach it today).
 */
export async function exportSqliteSession(
    connection: WaSqliteConnection,
    sessionId: string
): Promise<WaSqliteSessionSnapshot> {
    assertSessionId(sessionId)
    return connection.runInTransaction(() => {
        const tables: Record<string, readonly WaSqliteSerializedRow[]> = {}
        for (const table of EXPORT_TABLES) {
            if (!tableExists(connection, table)) {
                continue
            }
            const rows = connection.all<Record<string, unknown>>(
                `SELECT * FROM ${table} WHERE session_id = ? ORDER BY rowid`,
                [sessionId]
            )
            tables[table] = rows.map((row) => {
                const serialized: Record<string, WaSqliteSerializedValue> = {}
                for (const column of Object.keys(row)) {
                    serialized[column] = serializeValue(table, column, row[column])
                }
                return serialized
            })
        }
        return { schemaVersion: SNAPSHOT_SCHEMA_VERSION, sessionId, tables }
    })
}

/**
 * Writes a snapshot produced by {@link exportSqliteSession} into the destination, atomically:
 * either every row lands or the session is left as it was. Other sessions are never read
 * or modified.
 *
 * Order matters here. The migrations for the snapshot's domains run first, *outside* the
 * transaction: `ensureSqliteMigrations` opens its own `runInTransaction`, and nesting it
 * inside another one would wait forever on the connection's transaction queue. They are
 * idempotent, so a later failure leaves only empty tables behind (the same tables the client
 * creates on its first start); an existing session is detected before they run, so a refused
 * import leaves the file untouched. The write itself is then a single transaction that
 * validates every snapshot column against the destination's `PRAGMA table_info` (rejecting
 * unknown columns, which also guards the identifiers spliced into SQL), checks again for an
 * existing session, optionally clears it, and inserts the rows.
 *
 * The snapshot is untrusted input: tables, columns, value types and the `session_id` of every
 * row are checked, but its origin is not. Authenticate it before calling, and authorise
 * `overwrite`, which replaces the credentials of the session. A snapshot without any row is
 * refused, so a wrong or empty export can never wipe a session through `overwrite`. The size
 * of the snapshot is not limited here, bound it where it is received.
 *
 * @throws {WaSqliteSessionConflictError} the session already exists and `overwrite` is not `true`.
 */
export async function importSqliteSession(
    connection: WaSqliteConnection,
    snapshot: WaSqliteSessionSnapshot,
    options?: WaSqliteSessionImportOptions
): Promise<void> {
    const { sessionId, tables } = decodeSnapshot(snapshot)
    const overwrite = options?.overwrite === true

    if (!overwrite) {
        const existing = findConflicts(connection, sessionId)
        if (existing.length > 0) {
            throw new WaSqliteSessionConflictError(sessionId, existing)
        }
    }

    const domains = new Set<WaSqliteMigrationDomain>()
    for (const { table } of tables) {
        domains.add(TRANSFER_POLICY[table].domain)
    }
    await ensureSqliteMigrations(connection, [...domains])

    await connection.runInTransaction(() => {
        for (const { table, columns } of tables) {
            const known = readColumns(connection, table)
            if (known.size === 0) {
                throw new Error(
                    `sqlite session import: table "${table}" is missing at the destination`
                )
            }
            for (const column of columns) {
                if (!known.has(column)) {
                    throw new Error(
                        `sqlite session import: unknown column "${column}" for table "${table}" at the destination`
                    )
                }
            }
        }

        const conflicts = findConflicts(connection, sessionId)
        if (conflicts.length > 0 && !overwrite) {
            throw new WaSqliteSessionConflictError(sessionId, conflicts)
        }
        for (const table of conflicts) {
            connection.run(`DELETE FROM ${table} WHERE session_id = ?`, [sessionId])
        }

        for (const { table, rows, columns } of tables) {
            if (rows.length === 0) {
                continue
            }
            const insert = `INSERT INTO ${table} (${columns.map(quoteIdentifier).join(', ')}) VALUES (${columns
                .map(() => '?')
                .join(', ')})`
            for (const row of rows) {
                connection.run(
                    insert,
                    columns.map((column) => row[column])
                )
            }
        }
    })
}
