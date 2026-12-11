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
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const INTEGER_PATTERN = /^-?\d+$/
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/**
 * A single SQLite cell in JSON-safe form. `TEXT` is a string, `INTEGER`/`REAL` a finite
 * number, `NULL` is `null`, `BLOB` a base64 marker, and an `INTEGER` beyond `2^53` a
 * decimal-string marker, so a snapshot survives `JSON.stringify`/`JSON.parse` unchanged.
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
    readonly columns: ReadonlySet<string>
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
        if (value.$type === 'blob' && typeof value.base64 === 'string') {
            if (!BASE64_PATTERN.test(value.base64)) {
                throw new Error(`sqlite session snapshot: ${table}.${column} has invalid base64`)
            }
            return new Uint8Array(Buffer.from(value.base64, 'base64'))
        }
        if (
            value.$type === 'bigint' &&
            typeof value.value === 'string' &&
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
 * snapshot is rejected before any migration runs.
 */
function decodeSnapshot(snapshot: WaSqliteSessionSnapshot): readonly DecodedTable[] {
    if (!isRecord(snapshot)) {
        throw new Error('sqlite session snapshot must be an object')
    }
    if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
        throw new Error(
            `unsupported sqlite session snapshot schemaVersion ${String(snapshot.schemaVersion)}`
        )
    }
    assertSessionId(snapshot.sessionId)
    if (!isRecord(snapshot.tables)) {
        throw new Error('sqlite session snapshot tables must be an object')
    }

    for (const table of Object.keys(snapshot.tables)) {
        if (!hasOwn(TRANSFER_POLICY, table)) {
            throw new Error(`sqlite session snapshot has unknown table "${table}"`)
        }
        if (TRANSFER_POLICY[table as TransferTable].action !== 'export') {
            throw new Error(`sqlite session snapshot has non-transferable table "${table}"`)
        }
    }

    const decoded: DecodedTable[] = []
    for (const table of EXPORT_TABLES) {
        if (!hasOwn(snapshot.tables, table)) {
            continue
        }
        const serializedRows: unknown = snapshot.tables[table]
        if (!Array.isArray(serializedRows)) {
            throw new Error(`sqlite session snapshot table "${table}" must be an array of rows`)
        }
        const columns = new Set<string>()
        const rows = serializedRows.map((serializedRow: unknown) => {
            if (!isRecord(serializedRow)) {
                throw new Error(`sqlite session snapshot table "${table}" has a non-object row`)
            }
            const row: Record<string, unknown> = {}
            for (const column of Object.keys(serializedRow)) {
                row[column] = deserializeValue(table, column, serializedRow[column])
                columns.add(column)
            }
            if (row.session_id !== snapshot.sessionId) {
                throw new Error(
                    `sqlite session snapshot table "${table}" has a row outside session "${snapshot.sessionId}"`
                )
            }
            return row
        })
        decoded.push({ table, rows, columns })
    }
    return decoded
}

/**
 * Reads every transferable row of `sessionId` into a JSON-safe snapshot. The source is
 * never modified (copy-only): deleting the origin is the caller's decision.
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
 * either every row lands or the destination is left untouched. Other sessions are never read
 * or modified.
 *
 * Order matters here. The migrations for the snapshot's domains run first, *outside* the
 * transaction: `ensureSqliteMigrations` opens its own `runInTransaction`, and nesting it
 * inside another one would wait forever on the connection's transaction queue. They are
 * idempotent, so a later failure leaves only empty tables behind. The write itself is then a
 * single transaction that validates every snapshot column against the destination's
 * `PRAGMA table_info` (rejecting unknown columns, which also guards the identifiers spliced
 * into SQL), checks for an existing session, optionally clears it, and inserts the rows.
 *
 * @throws {WaSqliteSessionConflictError} the session already exists and `overwrite` is not `true`.
 */
export async function importSqliteSession(
    connection: WaSqliteConnection,
    snapshot: WaSqliteSessionSnapshot,
    options?: WaSqliteSessionImportOptions
): Promise<void> {
    const decoded = decodeSnapshot(snapshot)
    const { sessionId } = snapshot
    const domains = new Set<WaSqliteMigrationDomain>()
    for (const { table } of decoded) {
        domains.add(TRANSFER_POLICY[table].domain)
    }
    await ensureSqliteMigrations(connection, [...domains])

    await connection.runInTransaction(() => {
        for (const { table, columns } of decoded) {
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

        const existing = EXPORT_TABLES.filter((table) => tableExists(connection, table))
        const conflicts = existing.filter(
            (table) =>
                connection.get(`SELECT 1 AS present FROM ${table} WHERE session_id = ? LIMIT 1`, [
                    sessionId
                ]) !== null
        )
        if (conflicts.length > 0 && options?.overwrite !== true) {
            throw new WaSqliteSessionConflictError(sessionId, conflicts)
        }
        for (const table of existing) {
            connection.run(`DELETE FROM ${table} WHERE session_id = ?`, [sessionId])
        }

        for (const { table, rows } of decoded) {
            for (const row of rows) {
                const columns = Object.keys(row)
                if (columns.length === 0) {
                    throw new Error(`sqlite session import: table "${table}" has an empty row`)
                }
                connection.run(
                    `INSERT INTO ${table} (${columns.map(quoteIdentifier).join(', ')}) VALUES (${columns
                        .map(() => '?')
                        .join(', ')})`,
                    columns.map((column) => row[column])
                )
            }
        }
    })
}
