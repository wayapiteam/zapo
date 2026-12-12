/**
 * Cross-check: a session exported from one SQLite file and imported into another resumes
 * without a QR, keeps its Signal/sender-key state in both directions, and does not disturb
 * the neighbouring sessions that stay online on either file the whole time.
 *
 * Real SDK + real SQLite stores + FakeWaServer. Nothing is mocked except the WhatsApp server.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createStore, WaClient, type WaClientEventMap } from 'zapo-js'

import {
    createSqliteStore,
    exportSqliteSession,
    importSqliteSession,
    openSqliteConnection,
    type WaSqliteConnection,
    type WaSqliteSessionSnapshot
} from '@wayapiteam/zapo-store-sqlite'

import type { FakePeer } from '../api/FakePeer'
import { FakeWaServer, type WaFakeConnectionPipeline } from '../api/FakeWaServer'
import { parsePairingQrString } from '../protocol/auth/pair-device'

type MessageEvent = Parameters<WaClientEventMap['message']>[0]

interface Account {
    readonly label: string
    readonly sessionId: string
    readonly username: string
    readonly peerJid: string
    readonly groupJid: string
    readonly peer: FakePeer
    client: WaClient
    loginPipeline: WaFakeConnectionPipeline
}

function waitForMessage(
    client: WaClient,
    predicate: (event: MessageEvent) => boolean,
    timeoutMs = 10_000
): Promise<MessageEvent> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error('timed out waiting for matching message')),
            timeoutMs
        )
        const listener: WaClientEventMap['message'] = (event) => {
            if (predicate(event)) {
                clearTimeout(timer)
                client.off('message', listener)
                resolve(event)
            }
        }
        client.on('message', listener)
    })
}

function buildClient(
    server: FakeWaServer,
    connection: WaSqliteConnection,
    sessionId: string
): WaClient {
    const store = createStore({
        backends: { sqlite: createSqliteStore({ connection }) },
        providers: {
            auth: 'sqlite',
            signal: 'sqlite',
            preKey: 'sqlite',
            session: 'sqlite',
            identity: 'sqlite',
            senderKey: 'sqlite',
            appState: 'sqlite',
            privacyToken: 'sqlite',
            messages: 'none',
            threads: 'none',
            contacts: 'none'
        },
        cacheProviders: {
            retry: 'sqlite',
            groupMetadata: 'sqlite',
            deviceList: 'sqlite',
            messageSecret: 'sqlite'
        }
    })
    return new WaClient({
        store,
        sessionId,
        chatSocketUrls: [server.url],
        connectTimeoutMs: 60_000,
        proxy: { mediaUpload: server.mediaProxyAgent, mediaDownload: server.mediaProxyAgent },
        testHooks: { noiseRootCa: server.noiseRootCa }
    })
}

/**
 * Records every authenticated connection. The fake server has no notion of "the same account
 * connected twice" (it neither kicks the older socket nor reports the overlap), so the test
 * keeps its own ledger and reads `isAuthenticated()` off the pipelines, which turns false as
 * soon as the socket closes.
 */
class LoginLedger {
    public readonly pipelines: WaFakeConnectionPipeline[] = []

    public constructor(server: FakeWaServer) {
        server.onAuthenticatedPipeline((pipeline) => {
            if (pipeline.clientPayload?.kind === 'login') {
                this.pipelines.push(pipeline)
            }
        })
    }

    public forUsername(username: string): readonly WaFakeConnectionPipeline[] {
        return this.pipelines.filter(
            (pipeline) =>
                pipeline.clientPayload?.kind === 'login' &&
                String(pipeline.clientPayload.username) === username
        )
    }

    public liveFor(username: string): readonly WaFakeConnectionPipeline[] {
        return this.forUsername(username).filter((pipeline) => pipeline.isAuthenticated())
    }

    public async waitForNthLogin(
        username: string,
        count: number,
        timeoutMs = 20_000
    ): Promise<WaFakeConnectionPipeline> {
        const deadline = Date.now() + timeoutMs
        for (;;) {
            const logins = this.forUsername(username)
            if (logins.length >= count) {
                return logins[count - 1]
            }
            if (Date.now() >= deadline) {
                throw new Error(`timed out waiting for login #${count} of ${username}`)
            }
            await new Promise((resolve) => setTimeout(resolve, 20))
        }
    }
}

async function pairAndCreateAccount(
    server: FakeWaServer,
    ledger: LoginLedger,
    connection: WaSqliteConnection,
    input: { readonly label: string; readonly username: string; readonly peerUsername: string }
): Promise<Account> {
    const sessionId = input.label
    const client = buildClient(server, connection, sessionId)
    const materialPromise = new Promise<{
        readonly advSecretKey: Uint8Array
        readonly identityPublicKey: Uint8Array
    }>((resolve) => {
        client.once('auth_qr', (event: Parameters<WaClientEventMap['auth_qr']>[0]) => {
            const parsed = parsePairingQrString(event.qr)
            resolve({
                advSecretKey: parsed.advSecretKey,
                identityPublicKey: parsed.identityPublicKey
            })
        })
    })
    const pairedPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('auth_paired timeout')), 60_000)
        client.once('auth_paired', () => {
            clearTimeout(timer)
            resolve()
        })
    })

    const registrationPipelinePromise = server.waitForNextAuthenticatedPipeline()
    await client.connect()
    const registrationPipeline = await registrationPipelinePromise
    await server.runPairing(
        registrationPipeline,
        { deviceJid: `${input.username}:1@s.whatsapp.net` },
        () => materialPromise
    )
    await pairedPromise
    const loginPipeline = await ledger.waitForNthLogin(input.username, 1)

    const peerJid = `${input.peerUsername}@s.whatsapp.net`
    const groupJid = `1203630${input.username.slice(-6)}00@g.us`
    const peer = await server.createFakePeer({ jid: peerJid }, loginPipeline)
    // `server.createFakeGroup` writes to the default session; this account lives in its own.
    server.sessionFor(loginPipeline).registries.createFakeGroup({
        groupJid,
        subject: `${input.label} group`,
        participants: [peer]
    })
    await server.triggerPreKeyUpload(loginPipeline)
    return {
        label: input.label,
        sessionId,
        username: input.username,
        peerJid,
        groupJid,
        peer,
        client,
        loginPipeline
    }
}

/**
 * `FakePeer` pushes through the connection it was created with. The peer keeps its Signal
 * identity and ratchet state across a transfer, only the account's socket changes, so the
 * push target is pointed at the resumed connection.
 */
function retargetPeer(peer: FakePeer, pipeline: WaFakeConnectionPipeline): void {
    const holder = peer as unknown as {
        deps: {
            pushStanza: (
                stanza: Parameters<WaFakeConnectionPipeline['sendStanza']>[0]
            ) => Promise<void>
        }
    }
    holder.deps = { ...holder.deps, pushStanza: (stanza) => pipeline.sendStanza(stanza) }
}

/** One 1:1 and one group round trip, each direction, on `account`'s current client. */
async function exchange(account: Account, tag: string): Promise<void> {
    const { client, peer, peerJid, groupJid, username } = account
    const meJid = `${username}@s.whatsapp.net`

    const oneOnOneIn = waitForMessage(
        client,
        (event) => event.message?.conversation === `${tag} 1:1 peer->client`
    )
    await peer.sendConversation(`${tag} 1:1 peer->client`)
    assert.equal((await oneOnOneIn).message?.conversation, `${tag} 1:1 peer->client`)

    const oneOnOneOut = peer.expectMessage({ timeoutMs: 10_000 })
    await client.message.send(peerJid, { conversation: `${tag} 1:1 client->peer` })
    assert.equal((await oneOnOneOut).message.conversation, `${tag} 1:1 client->peer`)

    const groupIn = waitForMessage(
        client,
        (event) =>
            event.key.remoteJid === groupJid &&
            event.message?.conversation === `${tag} group peer->client`
    )
    await peer.sendGroupConversation(groupJid, `${tag} group peer->client`)
    assert.equal((await groupIn).message?.conversation, `${tag} group peer->client`)

    const groupOut = peer.expectGroupMessage(groupJid, { timeoutMs: 10_000, senderJid: meJid })
    await client.message.send(groupJid, { conversation: `${tag} group client->peer` })
    const received = await groupOut
    assert.equal(received.encType, 'skmsg')
    assert.equal(received.message.conversation, `${tag} group client->peer`)
}

async function neighbourTraffic(
    neighbours: readonly Account[],
    tagPrefix: string,
    rounds: number
): Promise<void> {
    for (let round = 1; round <= rounds; round += 1) {
        await Promise.all(
            neighbours.map((account) =>
                exchange(account, `${account.label} ${tagPrefix} #${round}`)
            )
        )
    }
}

test(
    'a transferred session resumes without QR while neighbours on both files stay online',
    {
        timeout: 240_000
    },
    async () => {
        const dir = await mkdtemp(join(tmpdir(), 'zapo-session-transfer-'))
        const server = await FakeWaServer.start({
            sessionKey: ({ clientPayload }) =>
                clientPayload.kind === 'login' ? String(clientPayload.username) : 'pending'
        })
        const ledger = new LoginLedger(server)
        const sourceConnection = await openSqliteConnection({
            path: join(dir, 'source.sqlite'),
            sessionId: 'source'
        })
        const destConnection = await openSqliteConnection({
            path: join(dir, 'dest.sqlite'),
            sessionId: 'dest'
        })
        const clients: WaClient[] = []

        try {
            // A and B share the source file; C lives alone in the destination file.
            const a = await pairAndCreateAccount(server, ledger, sourceConnection, {
                label: 'acct-a',
                username: '5511111111111',
                peerUsername: '5511777777771'
            })
            clients.push(a.client)
            const b = await pairAndCreateAccount(server, ledger, sourceConnection, {
                label: 'acct-b',
                username: '5522222222222',
                peerUsername: '5522777777772'
            })
            clients.push(b.client)
            const c = await pairAndCreateAccount(server, ledger, destConnection, {
                label: 'acct-c',
                username: '5533333333333',
                peerUsername: '5533777777773'
            })
            clients.push(c.client)
            const neighbours = [b, c]
            const neighbourLogins = new Map(neighbours.map((n) => [n.username, n.loginPipeline]))
            let neighbourQrs = 0
            for (const neighbour of neighbours) {
                neighbour.client.on('auth_qr', () => {
                    neighbourQrs += 1
                })
            }

            // Before: every session talks 1:1 and in its group, building real Signal and sender-key state.
            await Promise.all(
                [a, b, c].map((account) => exchange(account, `${account.label} before`))
            )
            await neighbourTraffic(neighbours, 'before-extra', 1)

            // Stop A at the source and copy it out. The origin keeps every row.
            await a.client.disconnect()
            const snapshot: WaSqliteSessionSnapshot = JSON.parse(
                JSON.stringify(await exportSqliteSession(sourceConnection, a.sessionId))
            )
            for (const table of [
                'auth_credentials',
                'signal_session',
                'signal_identity',
                'sender_keys',
                'sender_key_distribution',
                'group_participants_cache'
            ]) {
                assert.ok(
                    (snapshot.tables[table]?.length ?? 0) > 0,
                    `snapshot should carry ${table} rows after real traffic`
                )
            }
            assert.equal('mailbox_messages' in snapshot.tables, false)
            assert.equal('retry_outbound_messages' in snapshot.tables, false)

            // B and C keep trading messages while the copy is written and A resumes.
            const during = neighbourTraffic(neighbours, 'during', 3)
            during.catch(() => undefined)

            await importSqliteSession(destConnection, snapshot)

            const aAtDestination = buildClient(server, destConnection, a.sessionId)
            clients.push(aAtDestination)
            let resumedQrs = 0
            let resumedPairings = 0
            aAtDestination.on('auth_qr', () => {
                resumedQrs += 1
            })
            aAtDestination.on('auth_paired', () => {
                resumedPairings += 1
            })
            await aAtDestination.connect()
            const resumedPipeline = await ledger.waitForNthLogin(a.username, 2)
            assert.equal(resumedPipeline.clientPayload?.kind, 'login')
            assert.equal(resumedQrs, 0, 'a transferred session must resume without a QR')
            assert.equal(resumedPairings, 0)

            a.client = aAtDestination
            a.loginPipeline = resumedPipeline
            retargetPeer(a.peer, resumedPipeline)

            // A, now served from the destination file, keeps both conversations alive both ways.
            await exchange(a, `${a.label} after`)
            await during

            // After: all four live parties keep working, still on their original connections.
            await Promise.all(
                [a, b, c].map((account) => exchange(account, `${account.label} final`))
            )

            // Origin did not come back: one login for A before, one after, and only the latter is live.
            await new Promise((resolve) => setTimeout(resolve, 1_000))
            const aLogins = ledger.forUsername(a.username)
            assert.equal(aLogins.length, 2, 'the source must not reconnect after the transfer')
            assert.equal(aLogins[0].isAuthenticated(), false)
            assert.deepEqual(ledger.liveFor(a.username), [resumedPipeline])

            // Neighbours never lost or reopened their transport.
            for (const neighbour of neighbours) {
                assert.deepEqual(ledger.forUsername(neighbour.username), [
                    neighbourLogins.get(neighbour.username)
                ])
                assert.equal(neighbour.loginPipeline.isAuthenticated(), true)
            }
            assert.equal(neighbourQrs, 0)

            // Copy-only: the source file still holds A exactly as exported.
            assert.deepEqual(
                JSON.parse(
                    JSON.stringify(await exportSqliteSession(sourceConnection, a.sessionId))
                ),
                snapshot
            )
        } finally {
            await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)))
            sourceConnection.close()
            destConnection.close()
            await server.stop()
            await rm(dir, { recursive: true, force: true })
        }
    }
)
