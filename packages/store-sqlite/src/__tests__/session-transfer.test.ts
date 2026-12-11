import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openSqliteConnection, type WaSqliteConnection } from '../connection'
import { ensureSqliteMigrations } from '../migrations'
import {
    exportSqliteSession,
    importSqliteSession,
    WaSqliteSessionConflictError,
    type WaSqliteSessionSnapshot
} from '../session-transfer'
import type { WaSqliteMigrationDomain, WaSqliteTableNameOverrides } from '../types'

import { TEST_SQLITE_DRIVER } from './_helpers'

const ALL_DOMAINS: readonly WaSqliteMigrationDomain[] = [
    'auth',
    'signal',
    'senderKey',
    'appState',
    'retry',
    'participants',
    'deviceList',
    'mailbox',
    'privacyToken',
    'messageSecret',
    'chatMetadata'
]
const GROUP_FREE_DOMAINS: readonly WaSqliteMigrationDomain[] = ALL_DOMAINS.filter(
    (domain) => domain !== 'participants' && domain !== 'deviceList'
)

const EXPORTED_TABLES = [
    'auth_credentials',
    'signal_meta',
    'signal_registration',
    'signal_signed_prekey',
    'signal_prekey',
    'signal_session',
    'signal_identity',
    'sender_keys',
    'sender_key_distribution',
    'appstate_sync_keys',
    'appstate_collection_versions',
    'appstate_collection_index_values',
    'privacy_tokens',
    'message_secrets_cache',
    'group_participants_cache',
    'device_list_cache'
] as const
const EXCLUDED_TABLES = [
    'retry_outbound_messages',
    'retry_inbound_counters',
    'mailbox_messages',
    'mailbox_threads',
    'mailbox_contacts',
    'chat_metadata_cache'
] as const
const ALL_TABLES: readonly string[] = [...EXPORTED_TABLES, ...EXCLUDED_TABLES]

type Row = Record<string, unknown>

function bytes(length: number, seed: number): Uint8Array {
    const out = new Uint8Array(length)
    for (let index = 0; index < length; index += 1) {
        out[index] = (seed * 31 + index * 7) & 0xff
    }
    return out
}

function insert(connection: WaSqliteConnection, table: string, row: Row): void {
    const columns = Object.keys(row)
    connection.run(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        columns.map((column) => row[column])
    )
}

/** Rows for every table of `sessionId`; `groups: false` skips the participants/device caches. */
function seedSession(
    connection: WaSqliteConnection,
    sessionId: string,
    seed: number,
    options: { readonly groups?: boolean } = {}
): void {
    const s = sessionId
    insert(connection, 'auth_credentials', {
        session_id: s,
        noise_pub_key: bytes(32, seed + 1),
        noise_priv_key: bytes(32, seed + 2),
        registration_id: 1000 + seed,
        identity_pub_key: bytes(33, seed + 3),
        identity_priv_key: bytes(32, seed + 4),
        signed_prekey_id: 7,
        signed_prekey_pub_key: bytes(33, seed + 5),
        signed_prekey_priv_key: bytes(32, seed + 6),
        signed_prekey_signature: bytes(64, seed + 7),
        adv_secret_key: bytes(32, seed + 8),
        me_jid: `55119${seed}@s.whatsapp.net`,
        routing_info: bytes(5, seed + 9),
        account_creation_ts: 1_700_000_000_000 + seed,
        login_counter: seed
    })
    insert(connection, 'signal_meta', {
        session_id: s,
        server_has_prekeys: 1,
        next_prekey_id: 100 + seed,
        signed_prekey_rotation_ts: 1_700_000_000_123
    })
    insert(connection, 'signal_registration', {
        session_id: s,
        registration_id: 1000 + seed,
        identity_pub_key: bytes(33, seed + 3),
        identity_priv_key: bytes(32, seed + 4)
    })
    insert(connection, 'signal_signed_prekey', {
        session_id: s,
        key_id: 7,
        pub_key: bytes(33, seed + 5),
        priv_key: bytes(32, seed + 6),
        signature: bytes(64, seed + 7),
        uploaded: 1
    })
    for (const keyId of [1, 2, 3]) {
        insert(connection, 'signal_prekey', {
            session_id: s,
            key_id: keyId,
            pub_key: bytes(33, seed + keyId),
            priv_key: bytes(32, seed + keyId + 10),
            uploaded: keyId % 2
        })
    }
    insert(connection, 'signal_session', {
        session_id: s,
        user: '5511777777777',
        server: 's.whatsapp.net',
        device: 0,
        record: bytes(300, seed + 11)
    })
    insert(connection, 'signal_identity', {
        session_id: s,
        user: '5511777777777',
        server: 's.whatsapp.net',
        device: 0,
        identity_key: bytes(33, seed + 12)
    })
    for (const table of ['sender_keys', 'sender_key_distribution']) {
        insert(connection, table, {
            session_id: s,
            group_id: '120363111111111111@g.us',
            sender_user: '5511777777777',
            sender_server: 's.whatsapp.net',
            sender_device: 0,
            ...(table === 'sender_keys'
                ? { record: bytes(200, seed + 13) }
                : { key_id: 42, timestamp_ms: 1_700_000_000_999 })
        })
    }
    insert(connection, 'appstate_sync_keys', {
        session_id: s,
        key_id: bytes(8, seed + 14),
        key_data: bytes(32, seed + 15),
        timestamp: 1_700_000_000_000,
        fingerprint: null,
        key_epoch: 3
    })
    insert(connection, 'appstate_collection_versions', {
        session_id: s,
        collection: 'regular',
        version: 11,
        hash: bytes(128, seed + 16)
    })
    insert(connection, 'appstate_collection_index_values', {
        session_id: s,
        collection: 'regular',
        index_mac_hex: 'aabbcc',
        value_mac: bytes(32, seed + 17)
    })
    insert(connection, 'privacy_tokens', {
        session_id: s,
        jid: '5511777777777@s.whatsapp.net',
        tc_token: bytes(20, seed + 18),
        tc_token_timestamp: 1_700_000_000,
        tc_token_sender_timestamp: null,
        nct_salt: null,
        updated_at_ms: 1_700_000_000_000
    })
    insert(connection, 'message_secrets_cache', {
        session_id: s,
        message_id: 'MSG-1',
        secret: bytes(32, seed + 19),
        sender_jid: '',
        expires_at_ms: 1_800_000_000_000
    })
    if (options.groups !== false) {
        insert(connection, 'group_participants_cache', {
            session_id: s,
            group_jid: '120363111111111111@g.us',
            participants_json: '["a@s.whatsapp.net","b@s.whatsapp.net"]',
            updated_at_ms: 1,
            expires_at_ms: 2,
            ephemeral: 604800,
            ephemeral_trigger: null
        })
        insert(connection, 'device_list_cache', {
            session_id: s,
            user_jid: '5511777777777@s.whatsapp.net',
            device_jids_json: '["5511777777777@s.whatsapp.net"]',
            updated_at_ms: 1,
            expires_at_ms: 2,
            alt_user_jid: null
        })
    }
    // Tables that must never travel with the session.
    insert(connection, 'retry_outbound_messages', {
        session_id: s,
        message_id: 'R1',
        to_jid: 'x@s.whatsapp.net',
        replay_mode: 'plain',
        replay_payload: bytes(10, seed),
        state: 'pending',
        updated_at_ms: 1,
        expires_at_ms: 2
    })
    insert(connection, 'retry_inbound_counters', {
        session_id: s,
        message_id: 'R1',
        requester_jid: 'x@s.whatsapp.net',
        retry_count: 1,
        expires_at_ms: 2
    })
    insert(connection, 'mailbox_messages', {
        session_id: s,
        message_id: 'M1',
        thread_jid: 'x@s.whatsapp.net',
        from_me: 0,
        message_bytes: bytes(10, seed)
    })
    insert(connection, 'mailbox_threads', { session_id: s, jid: 'x@s.whatsapp.net' })
    insert(connection, 'mailbox_contacts', {
        session_id: s,
        jid: 'x@s.whatsapp.net',
        last_updated_ms: 1
    })
    insert(connection, 'chat_metadata_cache', {
        session_id: s,
        chat_jid: 'x@s.whatsapp.net',
        updated_at_ms: 1,
        expires_at_ms: 2
    })
}

function tableExists(connection: WaSqliteConnection, table: string): boolean {
    // Canonical name embedded in the SQL so connection-level `tableNames` overrides apply.
    return (
        connection.get(
            `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '${table}'`
        ) !== null
    )
}

function normalize(value: unknown): unknown {
    if (value instanceof Uint8Array) {
        return `blob:${Buffer.from(value).toString('hex')}`
    }
    return value
}

/** Every row of `sessionId` in the listed (existing) tables, blobs rendered as hex. */
function dump(
    connection: WaSqliteConnection,
    sessionId: string,
    tables: readonly string[] = ALL_TABLES
): Record<string, readonly Row[]> {
    const out: Record<string, readonly Row[]> = {}
    for (const table of tables) {
        if (!tableExists(connection, table)) {
            continue
        }
        out[table] = connection
            .all<Row>(`SELECT * FROM ${table} WHERE session_id = ? ORDER BY rowid`, [sessionId])
            .map((row) =>
                Object.fromEntries(
                    Object.entries(row).map(([key, value]) => [key, normalize(value)])
                )
            )
    }
    return out
}

function totalRows(dumped: Record<string, readonly Row[]>): number {
    return Object.values(dumped).reduce((sum, rows) => sum + rows.length, 0)
}

interface Fixture {
    readonly source: WaSqliteConnection
    readonly dest: WaSqliteConnection
    readonly sourcePath: string
    readonly destPath: string
}

async function withFixture(
    run: (fixture: Fixture) => Promise<void>,
    options: {
        readonly sourceDomains?: readonly WaSqliteMigrationDomain[] | null
        readonly destDomains?: readonly WaSqliteMigrationDomain[] | null
        readonly sourceTableNames?: WaSqliteTableNameOverrides
        readonly destTableNames?: WaSqliteTableNameOverrides
    } = {}
): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'zapo-sqlite-transfer-'))
    const sourcePath = join(dir, 'source.sqlite')
    const destPath = join(dir, 'dest.sqlite')
    const source = await openSqliteConnection({
        path: sourcePath,
        sessionId: 'unused',
        driver: TEST_SQLITE_DRIVER,
        tableNames: options.sourceTableNames
    })
    const dest = await openSqliteConnection({
        path: destPath,
        sessionId: 'unused',
        driver: TEST_SQLITE_DRIVER,
        tableNames: options.destTableNames
    })
    try {
        if (options.sourceDomains !== null) {
            await ensureSqliteMigrations(source, options.sourceDomains ?? ALL_DOMAINS)
        }
        if (options.destDomains !== null && options.destDomains !== undefined) {
            await ensureSqliteMigrations(dest, options.destDomains)
        }
        await run({ source, dest, sourcePath, destPath })
    } finally {
        source.close()
        dest.close()
        await rm(dir, { recursive: true, force: true })
    }
}

/** Snapshot as a transport would deliver it: through JSON text. */
async function exportViaJson(
    connection: WaSqliteConnection,
    sessionId: string
): Promise<WaSqliteSessionSnapshot> {
    return JSON.parse(JSON.stringify(await exportSqliteSession(connection, sessionId)))
}

test('copies one session, leaving the source and neighbouring sessions untouched', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            seedSession(source, 'B', 20)
            seedSession(dest, 'C', 30)
            const sourceA = dump(source, 'A')
            const sourceB = dump(source, 'B')
            const destC = dump(dest, 'C')

            const snapshot = await exportViaJson(source, 'A')
            await importSqliteSession(dest, snapshot)

            // Transferable tables arrive byte for byte; excluded ones never do.
            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), dump(source, 'A', EXPORTED_TABLES))
            assert.equal(totalRows(dump(dest, 'A', EXCLUDED_TABLES)), 0)
            assert.deepEqual(Object.keys(snapshot.tables).sort(), [...EXPORTED_TABLES].sort())
            assert.equal(snapshot.schemaVersion, 1)
            assert.equal(snapshot.sessionId, 'A')

            // Copy-only: nothing was removed or changed at the origin.
            assert.deepEqual(dump(source, 'A'), sourceA)
            assert.deepEqual(dump(source, 'B'), sourceB)
            // Neighbours at the destination are intact and B never leaked in.
            assert.deepEqual(dump(dest, 'C'), destC)
            assert.equal(totalRows(dump(dest, 'B')), 0)
        },
        { destDomains: ALL_DOMAINS }
    )
})

test('round-trips every SQLite storage class exactly, including through JSON', async () => {
    await withFixture(
        async ({ source, dest }) => {
            const everyByte = Uint8Array.from({ length: 256 }, (_, index) => index)
            seedSession(source, 'A', 1)
            source.run(
                'UPDATE auth_credentials SET noise_pub_key = ?, signed_identity = ?, platform = ?, me_display_name = ?, me_lid = ?, last_success_ts = ? WHERE session_id = ?',
                [
                    everyByte,
                    new Uint8Array(0),
                    'text with \'quotes\', "double", emoji 🚀 and \u0000-free unicode ñ',
                    '',
                    null,
                    Number.MAX_SAFE_INTEGER,
                    'A'
                ]
            )
            source.run('UPDATE auth_credentials SET props_version = ? WHERE session_id = ?', [
                -42,
                'A'
            ])
            source.run('UPDATE auth_credentials SET ab_props_version = ? WHERE session_id = ?', [
                -1.5,
                'A'
            ])

            await importSqliteSession(dest, await exportViaJson(source, 'A'))

            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), dump(source, 'A', EXPORTED_TABLES))
            const row = dest.get<Row>(
                'SELECT noise_pub_key, signed_identity, me_lid, last_success_ts, props_version FROM auth_credentials WHERE session_id = ?',
                ['A']
            )
            assert.ok(row)
            assert.ok(row.noise_pub_key instanceof Uint8Array)
            assert.deepEqual(new Uint8Array(row.noise_pub_key), everyByte)
            assert.ok(row.signed_identity instanceof Uint8Array)
            assert.equal(row.signed_identity.byteLength, 0)
            assert.equal(row.me_lid, null)
            assert.equal(row.last_success_ts, Number.MAX_SAFE_INTEGER)
            assert.equal(row.props_version, -42)
            assert.equal(
                dest.get<Row>(
                    'SELECT ab_props_version AS v FROM auth_credentials WHERE session_id = ?',
                    ['A']
                )?.v,
                -1.5
            )
        },
        { destDomains: [] }
    )
})

test('integers beyond 2^53 use a typed marker on import and are refused on export', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 1)
            const snapshot = await exportViaJson(source, 'A')
            const authRow = snapshot.tables.auth_credentials[0]
            const patched: WaSqliteSessionSnapshot = {
                ...snapshot,
                tables: {
                    ...snapshot.tables,
                    auth_credentials: [
                        {
                            ...authRow,
                            account_creation_ts: { $type: 'bigint', value: '9223372036854775807' }
                        }
                    ]
                }
            }
            await importSqliteSession(dest, patched)
            const stored = dest.get<{ readonly v: string }>(
                'SELECT CAST(account_creation_ts AS TEXT) AS v FROM auth_credentials WHERE session_id = ?',
                ['A']
            )
            assert.equal(stored?.v, '9223372036854775807')

            // The value cannot be represented as a JS number, so exporting must not round it.
            await assert.rejects(exportSqliteSession(dest, 'A'))

            const outOfRange: WaSqliteSessionSnapshot = {
                ...patched,
                tables: {
                    ...patched.tables,
                    auth_credentials: [
                        {
                            ...authRow,
                            account_creation_ts: { $type: 'bigint', value: '9223372036854775808' }
                        }
                    ]
                }
            }
            await assert.rejects(
                importSqliteSession(dest, outOfRange, { overwrite: true }),
                /unsupported value/
            )
        },
        { destDomains: [] }
    )
})

test('rolls back the whole import when a statement fails halfway', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            seedSession(dest, 'C', 30)
            const destC = dump(dest, 'C')

            const snapshot = await exportViaJson(source, 'A')
            // The last table breaks a NOT NULL constraint after every earlier table was written.
            const broken: WaSqliteSessionSnapshot = {
                ...snapshot,
                tables: {
                    ...snapshot.tables,
                    device_list_cache: [
                        { ...snapshot.tables.device_list_cache[0], device_jids_json: null }
                    ]
                }
            }
            await assert.rejects(importSqliteSession(dest, broken), /NOT NULL/i)

            assert.equal(totalRows(dump(dest, 'A')), 0)
            assert.deepEqual(dump(dest, 'C'), destC)

            // The same destination still accepts the intact snapshot afterwards.
            await importSqliteSession(dest, snapshot)
            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), dump(source, 'A', EXPORTED_TABLES))
        },
        { destDomains: ALL_DOMAINS }
    )
})

test('imports into an empty destination for a session that never used groups', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10, { groups: false })
            const snapshot = await exportViaJson(source, 'A')
            assert.equal('group_participants_cache' in snapshot.tables, false)
            assert.equal('device_list_cache' in snapshot.tables, false)

            await importSqliteSession(dest, snapshot)

            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), dump(source, 'A', EXPORTED_TABLES))
            assert.equal(tableExists(dest, 'group_participants_cache'), false)
        },
        { sourceDomains: GROUP_FREE_DOMAINS, destDomains: null }
    )
})

test('creates group and device caches at an empty destination before writing the transaction', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            const snapshot = await exportViaJson(source, 'A')
            assert.equal(snapshot.tables.group_participants_cache.length, 1)
            assert.equal(snapshot.tables.device_list_cache.length, 1)
            // The destination is a brand new file: not even wa_migrations exists yet.
            assert.equal(tableExists(dest, 'wa_migrations'), false)

            await importSqliteSession(dest, snapshot)

            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), dump(source, 'A', EXPORTED_TABLES))
            const applied = dest.all<{ readonly id: string }>('SELECT id FROM wa_migrations')
            assert.ok(
                applied.some((row) => row.id === '0018_group_participants_cache_ephemeral_trigger')
            )
            assert.ok(applied.some((row) => row.id === '0013_device_list_cache_alt_user_jid'))
        },
        { destDomains: null }
    )
})

test('refuses to overwrite an existing session by default and leaves it untouched', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            seedSession(dest, 'A', 99)
            seedSession(dest, 'C', 30)
            const destA = dump(dest, 'A')
            const destC = dump(dest, 'C')
            const snapshot = await exportViaJson(source, 'A')

            for (const options of [undefined, {}, { overwrite: false }]) {
                await assert.rejects(importSqliteSession(dest, snapshot, options), (error) => {
                    assert.ok(error instanceof WaSqliteSessionConflictError)
                    assert.equal(error.sessionId, 'A')
                    assert.ok(error.tables.includes('auth_credentials'))
                    return true
                })
                assert.deepEqual(dump(dest, 'A'), destA)
                assert.deepEqual(dump(dest, 'C'), destC)
            }
        },
        { destDomains: ALL_DOMAINS }
    )
})

test('overwrite replaces only the target session atomically', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10, { groups: false })
            seedSession(dest, 'A', 99)
            seedSession(dest, 'C', 30)
            // Stale rows that exist only at the destination must disappear with the old session.
            insert(dest, 'signal_prekey', {
                session_id: 'A',
                key_id: 900,
                pub_key: bytes(33, 1),
                priv_key: bytes(32, 2),
                uploaded: 0
            })
            const destC = dump(dest, 'C')
            const sourceA = dump(source, 'A', EXPORTED_TABLES)
            const snapshot = await exportViaJson(source, 'A')

            await importSqliteSession(dest, snapshot, { overwrite: true })

            const after = dump(dest, 'A', EXPORTED_TABLES)
            assert.deepEqual(after, sourceA)
            assert.equal(after.group_participants_cache.length, 0)
            assert.equal(after.device_list_cache.length, 0)
            assert.equal(after.signal_prekey.length, 3)
            assert.deepEqual(dump(dest, 'C'), destC)
            // Non-transferable data of the replaced session is not this API's business.
            assert.equal(dump(dest, 'A', ['mailbox_messages']).mailbox_messages.length, 1)

            // A failing overwrite keeps the previous contents of the session.
            const before = dump(dest, 'A')
            const broken: WaSqliteSessionSnapshot = {
                ...snapshot,
                tables: {
                    ...snapshot.tables,
                    privacy_tokens: [{ ...snapshot.tables.privacy_tokens[0], updated_at_ms: null }]
                }
            }
            await assert.rejects(
                importSqliteSession(dest, broken, { overwrite: true }),
                /NOT NULL/i
            )
            assert.deepEqual(dump(dest, 'A'), before)
            assert.deepEqual(dump(dest, 'C'), destC)
        },
        { destDomains: ALL_DOMAINS }
    )
})

test('rejects excluded or unknown tables, unknown columns and malformed snapshots', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            seedSession(dest, 'C', 30)
            const destC = dump(dest, 'C')
            const snapshot = await exportViaJson(source, 'A')
            const withTable = (name: string, rows: unknown): WaSqliteSessionSnapshot =>
                ({
                    ...snapshot,
                    tables: { ...snapshot.tables, [name]: rows }
                }) as unknown as WaSqliteSessionSnapshot
            const authRow = snapshot.tables.auth_credentials[0]

            await assert.rejects(
                importSqliteSession(dest, withTable('mailbox_messages', [])),
                /non-transferable table "mailbox_messages"/
            )
            await assert.rejects(
                importSqliteSession(dest, withTable('wa_migrations', [])),
                /unknown table "wa_migrations"/
            )
            await assert.rejects(
                importSqliteSession(dest, withTable('sqlite_master', [])),
                /unknown table "sqlite_master"/
            )
            await assert.rejects(
                importSqliteSession(dest, withTable('constructor', [])),
                /unknown table "constructor"/
            )
            await assert.rejects(
                importSqliteSession(
                    dest,
                    withTable('auth_credentials', [{ ...authRow, from_a_newer_zapo: 1 }])
                ),
                /unknown column "from_a_newer_zapo" for table "auth_credentials"/
            )
            await assert.rejects(
                importSqliteSession(
                    dest,
                    withTable('auth_credentials', [
                        { ...authRow, 'x" ) ; DROP TABLE auth_credentials; --': 1 }
                    ])
                ),
                /invalid column name/
            )
            await assert.rejects(
                importSqliteSession(dest, { ...snapshot, schemaVersion: 2 } as never),
                /schemaVersion/
            )
            await assert.rejects(
                importSqliteSession(dest, { ...snapshot, sessionId: '' }),
                /sessionId/
            )
            await assert.rejects(
                importSqliteSession(dest, { ...snapshot, sessionId: 'Z' }),
                /outside session "Z"/
            )
            await assert.rejects(
                importSqliteSession(
                    dest,
                    withTable('auth_credentials', [
                        { ...authRow, noise_pub_key: { $type: 'blob', base64: '***' } }
                    ])
                ),
                /invalid base64/
            )
            await assert.rejects(
                importSqliteSession(
                    dest,
                    withTable('auth_credentials', [{ ...authRow, platform: true }])
                ),
                /unsupported value/
            )
            await assert.rejects(
                importSqliteSession(dest, null as never),
                /snapshot must be an object/
            )
            await assert.rejects(exportSqliteSession(source, ''), /sessionId/)

            assert.equal(totalRows(dump(dest, 'A')), 0)
            assert.deepEqual(dump(dest, 'C'), destC)
            assert.ok(tableExists(dest, 'auth_credentials'))
        },
        { destDomains: ALL_DOMAINS }
    )
})

test('round-trips a multi-megabyte blob and rejects a __proto__ column', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 1)
            const large = new Uint8Array(8 * 1024 * 1024).map((_, index) => (index * 31) & 0xff)
            source.run('UPDATE auth_credentials SET routing_info = ? WHERE session_id = ?', [
                large,
                'A'
            ])
            const snapshot = await exportViaJson(source, 'A')

            await importSqliteSession(dest, snapshot)
            const row = dest.get<Row>(
                'SELECT routing_info FROM auth_credentials WHERE session_id = ?',
                ['A']
            )
            assert.ok(row?.routing_info instanceof Uint8Array)
            assert.deepEqual(new Uint8Array(row.routing_info), large)

            const hostile = JSON.parse(
                '{"schemaVersion":1,"sessionId":"Z","tables":{"signal_meta":[{"session_id":"Z","__proto__":null}]}}'
            ) as WaSqliteSessionSnapshot
            await assert.rejects(importSqliteSession(dest, hostile), /invalid column name/)
            assert.equal(({} as Row).session_id, undefined)
            assert.equal(totalRows(dump(dest, 'Z')), 0)
        },
        { destDomains: [] }
    )
})

test('a refused import leaves the destination file untouched', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            insert(dest, 'auth_credentials', {
                session_id: 'A',
                noise_pub_key: bytes(32, 1),
                noise_priv_key: bytes(32, 2),
                registration_id: 1,
                identity_pub_key: bytes(33, 3),
                identity_priv_key: bytes(32, 4),
                signed_prekey_id: 1,
                signed_prekey_pub_key: bytes(33, 5),
                signed_prekey_priv_key: bytes(32, 6),
                signed_prekey_signature: bytes(64, 7),
                adv_secret_key: bytes(32, 8)
            })
            const snapshot = await exportViaJson(source, 'A')
            // The destination only knows the auth and signal domains: the conflict must be reported
            // before the group/device migrations of the snapshot would create their tables.
            assert.equal(tableExists(dest, 'group_participants_cache'), false)

            await assert.rejects(importSqliteSession(dest, snapshot), (error) => {
                assert.ok(error instanceof WaSqliteSessionConflictError)
                assert.equal(error.code, 'WA_SQLITE_SESSION_CONFLICT')
                return true
            })
            assert.equal(tableExists(dest, 'group_participants_cache'), false)
            assert.equal(tableExists(dest, 'device_list_cache'), false)
        },
        { destDomains: ['auth', 'signal'] }
    )
})

test('refuses a snapshot without rows, so overwrite can never wipe a session with it', async () => {
    await withFixture(
        async ({ dest }) => {
            seedSession(dest, 'A', 99)
            const destA = dump(dest, 'A')
            for (const tables of [
                {},
                { auth_credentials: [] }
            ] as WaSqliteSessionSnapshot['tables'][]) {
                await assert.rejects(
                    importSqliteSession(
                        dest,
                        { schemaVersion: 1, sessionId: 'A', tables },
                        { overwrite: true }
                    ),
                    /no rows for session "A"/
                )
            }
            assert.deepEqual(dump(dest, 'A'), destA)
        },
        { sourceDomains: null, destDomains: ALL_DOMAINS }
    )
})

test('rejects malformed rows, markers and integers cheaply and before any migration', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            const snapshot = await exportViaJson(source, 'A')
            const authRow = snapshot.tables.auth_credentials[0]
            const withAuth = (rows: unknown): WaSqliteSessionSnapshot =>
                ({
                    ...snapshot,
                    tables: { auth_credentials: rows }
                }) as unknown as WaSqliteSessionSnapshot
            const bigint = (value: string): Row => ({ $type: 'bigint', value })

            await assert.rejects(
                importSqliteSession(
                    dest,
                    withAuth([authRow, { session_id: 'A', registration_id: 1 }])
                ),
                /rows with different columns/
            )
            const started = Date.now()
            for (const value of [
                '0'.repeat(1_000_000) + '1',
                '9'.repeat(1_000_000),
                '007',
                '-',
                ''
            ]) {
                await assert.rejects(
                    importSqliteSession(
                        dest,
                        withAuth([{ ...authRow, account_creation_ts: bigint(value) }])
                    ),
                    /unsupported value/
                )
            }
            assert.ok(Date.now() - started < 1_000, 'oversized integers must be rejected at once')
            await assert.rejects(
                importSqliteSession(
                    dest,
                    withAuth([
                        { ...authRow, platform: { $type: 'blob', base64: 'AAAA', then: null } }
                    ])
                ),
                /unsupported value/
            )
            await assert.rejects(
                importSqliteSession(
                    dest,
                    withAuth([{ ...authRow, account_creation_ts: { ...bigint('1'), extra: 1 } }])
                ),
                /unsupported value/
            )
            // Every rejection above happened before the destination was touched.
            assert.equal(tableExists(dest, 'wa_migrations'), false)
        },
        { destDomains: null }
    )
})

test('reads the snapshot once: a sessionId that changes between reads cannot retarget the write', async () => {
    await withFixture(
        async ({ source, dest }) => {
            seedSession(source, 'A', 10)
            seedSession(dest, 'B', 30)
            const destB = dump(dest, 'B')
            const snapshot = await exportViaJson(source, 'A')
            let reads = 0
            const shifty = {
                schemaVersion: 1,
                tables: snapshot.tables,
                get sessionId(): string {
                    reads += 1
                    return reads <= 2 ? 'A' : 'B'
                }
            } as unknown as WaSqliteSessionSnapshot

            await importSqliteSession(dest, shifty, { overwrite: true })

            assert.deepEqual(dump(dest, 'B'), destB)
            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), dump(source, 'A', EXPORTED_TABLES))
        },
        { destDomains: ALL_DOMAINS }
    )
})

test('exports an unmigrated source as an empty snapshot', async () => {
    await withFixture(
        async ({ source }) => {
            const snapshot = await exportSqliteSession(source, 'A')
            assert.deepEqual(snapshot, { schemaVersion: 1, sessionId: 'A', tables: {} })
        },
        { sourceDomains: null }
    )
})

test('honours custom tableNames on both sides, including the sqlite_master lookup', async () => {
    const sourceTableNames: WaSqliteTableNameOverrides = {
        wa_migrations: 'src_migrations',
        auth_credentials: 'src_auth',
        signal_session: 'src_signal_sessions',
        group_participants_cache: 'src_groups'
    }
    const destTableNames: WaSqliteTableNameOverrides = {
        wa_migrations: 'dst_migrations',
        auth_credentials: 'dst_auth',
        signal_session: 'dst_signal_sessions',
        device_list_cache: 'dst_devices'
    }
    await withFixture(
        async ({ source, dest, sourcePath, destPath }) => {
            seedSession(source, 'A', 10, { groups: true })
            seedSession(dest, 'C', 30)
            const sourceA = dump(source, 'A', EXPORTED_TABLES)
            const destC = dump(dest, 'C')

            const snapshot = await exportViaJson(source, 'A')
            // Snapshots always speak canonical names, whatever the physical tables are called.
            assert.deepEqual(Object.keys(snapshot.tables).sort(), [...EXPORTED_TABLES].sort())
            assert.equal(snapshot.tables.auth_credentials.length, 1)
            assert.equal(snapshot.tables.group_participants_cache.length, 1)

            await importSqliteSession(dest, snapshot)

            assert.deepEqual(dump(dest, 'A', EXPORTED_TABLES), sourceA)
            assert.deepEqual(dump(dest, 'C'), destC)

            // Physical names, checked through connections without any override.
            const rawDest = await openSqliteConnection({
                path: destPath,
                sessionId: 'unused',
                driver: TEST_SQLITE_DRIVER,
                tableNames: { wa_migrations: 'dst_migrations' }
            })
            try {
                assert.equal(
                    rawDest.get<{ readonly n: number }>(
                        'SELECT COUNT(*) AS n FROM dst_auth WHERE session_id = ?',
                        ['A']
                    )?.n,
                    1
                )
                assert.equal(
                    rawDest.get<{ readonly n: number }>(
                        'SELECT COUNT(*) AS n FROM dst_signal_sessions WHERE session_id = ?',
                        ['A']
                    )?.n,
                    1
                )
                assert.equal(
                    rawDest.get<{ readonly n: number }>(
                        'SELECT COUNT(*) AS n FROM dst_devices WHERE session_id = ?',
                        ['A']
                    )?.n,
                    1
                )
            } finally {
                rawDest.close()
            }
            assert.notEqual(sourcePath, destPath)

            // Source tables keep their own physical names and content.
            assert.deepEqual(dump(source, 'A', EXPORTED_TABLES), sourceA)
        },
        {
            sourceDomains: ALL_DOMAINS,
            destDomains: ALL_DOMAINS,
            sourceTableNames,
            destTableNames
        }
    )
})
