import assert from 'node:assert/strict'
import test from 'node:test'

import type { WaClient, WaClientEventMap, WaConnectionEvent } from 'zapo-js'

import { FakeWaServer } from '../api/FakeWaServer'
import type { WaFakeConnectionPipeline } from '../infra/WaFakeConnectionPipeline'
import { parsePairingQrString } from '../protocol/auth/pair-device'
import {
    buildStreamErrorCode,
    buildStreamErrorDeviceRemoved,
    buildStreamErrorReplaced
} from '../protocol/stream/stream-error'

import { createZapoClient } from './helpers/zapo-client'

interface CloseEvent {
    readonly status: 'close'
    readonly reason: string
}

function waitForCloseReason(client: WaClient, timeoutMs = 5_000): Promise<CloseEvent> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`timed out waiting for connection close after ${timeoutMs}ms`)),
            timeoutMs
        )
        client.on('connection', (event) => {
            if (event.status === 'close') {
                clearTimeout(timer)
                resolve({ status: 'close', reason: String(event.reason) })
            }
        })
    })
}

async function pairClient(
    server: FakeWaServer,
    client: WaClient,
    pipeline: WaFakeConnectionPipeline
): Promise<void> {
    const qrPromise = new Promise<Parameters<WaClientEventMap['auth_qr']>[0]>((resolve) => {
        client.once('auth_qr', resolve)
    })
    const pairedPromise = new Promise<void>((resolve) => {
        client.once('auth_paired', () => resolve())
    })
    await server.runPairing(pipeline, { deviceJid: '5511999999999:1@s.whatsapp.net' }, async () => {
        const { advSecretKey, identityPublicKey } = parsePairingQrString((await qrPromise).qr)
        return { advSecretKey, identityPublicKey }
    })
    await pairedPromise
}

async function pushStreamErrorAndWaitForClose(
    server: FakeWaServer,
    streamError: ReturnType<typeof buildStreamErrorCode>
): Promise<{ readonly client: WaClient; readonly close: CloseEvent }> {
    server.scenario((s) => {
        s.afterAuth(async (pipeline) => {
            await new Promise((resolve) => setTimeout(resolve, 30))
            await pipeline.sendStanza(streamError)
        })
    })

    const { client } = createZapoClient(server, { sessionId: `stream-error-${Date.now()}` })
    const closePromise = waitForCloseReason(client)

    await client.connect()
    const close = await closePromise
    return { client, close }
}

test('stream:error code=516 logs out without reconnecting, and connect() pairs again', async () => {
    const server = await FakeWaServer.start()
    const sessionId = 'stream-error-force-logout'
    const { client, store } = createZapoClient(server, { sessionId })
    const auth = store.session(sessionId).auth
    const closes: Extract<WaConnectionEvent, { readonly status: 'close' }>[] = []
    let authenticatedPipelines = 0
    server.onAuthenticatedPipeline(() => {
        authenticatedPipelines += 1
    })
    client.on('connection', (event) => {
        if (event.status === 'close') {
            closes.push(event)
        }
    })

    try {
        await client.connect()
        const unpaired = await server.waitForAuthenticatedPipeline()

        // the server restarts the connection after pair-success
        const restartedPromise = server.waitForNextAuthenticatedPipeline()
        await pairClient(server, client, unpaired)
        const registered = await restartedPromise
        assert.ok((await auth.load())?.meJid)

        const closePromise = waitForCloseReason(client)
        await registered.sendStanza(buildStreamErrorCode(516))
        await closePromise
        const pipelinesAtClose = authenticatedPipelines
        await new Promise((resolve) => setTimeout(resolve, 500))

        assert.equal(authenticatedPipelines, pipelinesAtClose, 'client must not reconnect')
        assert.deepEqual(closes, [
            {
                status: 'close',
                reason: 'stream_error_force_logout',
                code: 516,
                isLogout: true,
                isNewLogin: false
            }
        ])
        assert.equal(await auth.load(), null)

        const freshPromise = server.waitForNextAuthenticatedPipeline()
        await client.connect()
        const fresh = await freshPromise
        const freshRestartedPromise = server.waitForNextAuthenticatedPipeline()
        await pairClient(server, client, fresh)
        await freshRestartedPromise
        assert.ok((await auth.load())?.meJid)
    } finally {
        await client.disconnect().catch(() => undefined)
        await server.stop()
    }
})

test('stream:error code=515 triggers a force-login style close', async () => {
    const server = await FakeWaServer.start()
    try {
        const { client, close } = await pushStreamErrorAndWaitForClose(
            server,
            buildStreamErrorCode(515)
        )
        assert.equal(close.status, 'close')
        assert.equal(close.reason, 'stream_error_force_login')
        await client.disconnect().catch(() => undefined)
    } finally {
        await server.stop()
    }
})

test('stream:error <conflict type="replaced"/> triggers stream_error_replaced close', async () => {
    const server = await FakeWaServer.start()
    try {
        const { client, close } = await pushStreamErrorAndWaitForClose(
            server,
            buildStreamErrorReplaced()
        )
        assert.equal(close.reason, 'stream_error_replaced')
        await client.disconnect().catch(() => undefined)
    } finally {
        await server.stop()
    }
})

test('stream:error <conflict type="device_removed"/> triggers stream_error_device_removed close', async () => {
    const server = await FakeWaServer.start()
    try {
        const { client, close } = await pushStreamErrorAndWaitForClose(
            server,
            buildStreamErrorDeviceRemoved()
        )
        assert.equal(close.reason, 'stream_error_device_removed')
        await client.disconnect().catch(() => undefined)
    } finally {
        await server.stop()
    }
})
