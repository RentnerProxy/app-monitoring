import { expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { ContractError, parseProtocolDocument, rpcLimits } from '@rentnerproxy/app-contracts'

import app from '../../app.config.json'
import { startDevCore } from '../../scripts/dev/core.ts'
import {
    createPlatformClient,
    followPlatformEvents,
    newIdempotencyKey,
    PlatformApiError,
    PlatformEventError,
    PlatformResponseError,
    waitForOperation,
    type PlatformClient,
    type PlatformEvent,
} from '../server/platform-client.ts'

const linuxTest = test.skipIf(process.platform !== 'linux')
const installationId = 'monitoring-fixture'
const grants = [
    { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' },
    { id: 'proxy.hosts.manage-owned.v1', scope: 'ownedProxyHosts' },
    { id: 'notifications.publish.v1', scope: 'installation' },
]
const notification = {
    category: 'monitoring',
    severity: 'info',
    title: 'Monitoring update',
    message: 'A new update is live.',
} as const
const upsert = {
    action: 'upsert',
    hostId: 'host-1',
    expectedRevision: null,
    hostname: 'app.example.net',
    upstream: { scheme: 'https', address: '192.0.2.1', port: 8443 },
} as const

interface Platform {
    core: ReturnType<typeof startDevCore>
    client: PlatformClient
    connect: (scope: { generation?: number; credential?: string }) => PlatformClient
    /** Send a raw request to core.sock with the credential and scope of generation 1. */
    send: (path: string, init: RequestInit) => Promise<Response>
}

async function withPlatform(run: (platform: Platform) => Promise<void>, capabilities = grants) {
    const directory = await mkdtemp('/tmp/rentnerproxy-client-')
    const socket = join(directory, 'core.sock')
    const credential = randomBytes(32).toString('base64url')
    const context = parseProtocolDocument('PlatformContext', {
        appId: app.id,
        installationId,
        generation: 1,
        runtimeProfile: app.requires.runtimeProfile,
        versions: { appProtocol: '1.1.0', platformApi: '1.1.0', uiBridge: '1.2.0' },
        capabilities,
    })
    const core = startDevCore({ socket, credential, context })
    const connect: Platform['connect'] = (scope) =>
        createPlatformClient({
            coreSocket: socket,
            coreAuthorization: 'Bearer ' + (scope.credential ?? credential),
            installationId,
            generation: scope.generation ?? 1,
        })
    const send: Platform['send'] = (path, init) =>
        fetch('http://localhost' + path, {
            ...init,
            unix: socket,
            headers: {
                ...(init.headers as Record<string, string>),
                Authorization: 'Bearer ' + credential,
                'X-App-Installation': installationId,
                'X-App-Generation': '1',
            },
        })
    try {
        await run({ core, client: connect({}), connect, send })
    } finally {
        await core.stop()
        await rm(directory, { recursive: true, force: true })
    }
}

/** Resolve with the platform problem that a call rejects with. */
async function problemOf(call: Promise<unknown>) {
    const error = await call.then(
        () => undefined,
        (rejection: unknown) => rejection,
    )
    if (!(error instanceof PlatformApiError)) throw new Error('Expected a platform problem')
    return error
}

async function firstEvent(events: AsyncGenerator<PlatformEvent>) {
    for await (const event of events) return event
    throw new Error('The event stream closed without an event')
}

linuxTest('Platform calls are typed and validated by the published contract', () =>
    withPlatform(async ({ client }) => {
        expect(await client.call('getPlatformContext')).toMatchObject({
            installationId,
            generation: 1,
        })
        const capability = { id: 'proxy.hosts.read.v1', scope: 'proxyHosts' } as const
        const check = { body: { capability, resourceId: 'host-1' } }
        expect(await client.call('checkAuthorization', check)).toStrictEqual({ allowed: true })
        const invalid = { body: { resourceId: 'host-1' } as never }
        await expect(client.call('checkAuthorization', invalid)).rejects.toBeInstanceOf(
            ContractError,
        )
    }),
)

linuxTest('A repeated change with its idempotency key applies once', () =>
    withPlatform(async ({ core, client }) => {
        const idempotencyKey = newIdempotencyKey()
        // The platform applies the change but its response is lost, so the client repeats it.
        core.dropNextResponse()
        await client.call('publishNotification', { idempotencyKey, body: notification })
        await client.call('publishNotification', { idempotencyKey, body: notification })
        expect(core.notifications).toStrictEqual([notification])

        const changed = { ...notification, message: 'Another update is live.' }
        const reused = await problemOf(
            client.call('publishNotification', { idempotencyKey, body: changed }),
        )
        expect(reused.conflict).toBe(true)
        expect(reused.problem).toMatchObject({ status: 409, code: 'conflict' })
        expect(core.notifications).toHaveLength(1)
    }),
)

linuxTest('Durable operations settle, replay by key and can be cancelled', () =>
    withPlatform(async ({ client }) => {
        const signal = AbortSignal.timeout(5_000)
        const create = { idempotencyKey: newIdempotencyKey(), body: upsert }
        const accepted = await client.call('updateOwnedProxyHost', create)
        expect(accepted.status).toBe('accepted')
        expect(await client.call('updateOwnedProxyHost', create)).toMatchObject({ id: accepted.id })
        expect(await waitForOperation(client, accepted, signal, 10)).toStrictEqual({
            id: accepted.id,
            status: 'succeeded',
        })
        // A retry after the operation settled still replays the original reply.
        expect(await client.call('updateOwnedProxyHost', create)).toStrictEqual(accepted)
        const { hosts } = await client.call('listProxyHosts', { body: { limit: 10 } })
        const [host] = hosts
        if (!host) throw new Error('The owned host is missing')
        expect(host).toMatchObject({ id: upsert.hostId, hostname: upsert.hostname })

        // A change based on an outdated revision fails and leaves the host as it is.
        const outdated = { idempotencyKey: newIdempotencyKey(), body: upsert }
        const conflicting = await client.call('updateOwnedProxyHost', outdated)
        expect(await waitForOperation(client, conflicting, signal, 10)).toMatchObject({
            status: 'failed',
            problem: { status: 409, code: 'hostRevisionConflict' },
        })

        const removal = {
            action: 'remove',
            hostId: host.id,
            expectedRevision: host.revision,
        } as const
        const pending = await client.call('updateOwnedProxyHost', {
            idempotencyKey: newIdempotencyKey(),
            body: removal,
        })
        const cancel = { pathParameter: pending.id, idempotencyKey: newIdempotencyKey() }
        expect(await client.call('cancelOperation', cancel)).toStrictEqual({
            id: pending.id,
            status: 'cancelled',
        })
        expect(await waitForOperation(client, pending, signal, 10)).toMatchObject({
            status: 'cancelled',
        })
    }),
)

linuxTest('The event stream resumes by cursor and resynchronizes after 410', () =>
    withPlatform(async ({ core, client }) => {
        core.publishEvent('proxyHostUpdated', 'host-1')
        core.publishEvent('proxyHostUpdated', 'host-2')
        const first = await firstEvent(client.events())
        expect(first).toMatchObject({ type: 'proxyHostUpdated', resourceId: 'host-1' })
        expect(await firstEvent(client.events(first.cursor))).toMatchObject({
            resourceId: 'host-2',
        })

        core.expireEvents()
        const expired = await problemOf(firstEvent(client.events(first.cursor)))
        expect(expired.cursorExpired).toBe(true)
        expect(expired.problem).toMatchObject({ status: 410, code: 'cursorExpired' })

        const following = new AbortController()
        const delivered: (string | undefined)[] = []
        let resyncs = 0
        await followPlatformEvents(client, {
            cursor: first.cursor,
            signal: following.signal,
            onResync: () => {
                resyncs += 1
                core.publishEvent('proxyHostCreated', 'host-3')
            },
            onEvent: (event) => {
                delivered.push(event.resourceId)
                following.abort()
            },
        })
        expect(resyncs).toBe(1)
        expect(delivered).toStrictEqual(['host-3'])
    }),
)

linuxTest('A stale generation (412) stops calls and the event stream', () =>
    withPlatform(async ({ core, client, connect }) => {
        // Another generation's headers or credential never pass core.sock either.
        for (const scope of [{ generation: 2 }, { credential: 'a'.repeat(43) }]) {
            const rejected = await problemOf(connect(scope).call('getPlatformContext'))
            expect(rejected.staleGeneration).toBe(true)
        }

        const following = followPlatformEvents(client, {
            signal: AbortSignal.timeout(5_000),
            onEvent: () => undefined,
            onResync: () => undefined,
        })
        await Bun.sleep(50)
        core.supersede()
        const stopped = await problemOf(following)
        expect(stopped.staleGeneration).toBe(true)
        expect(stopped.problem).toMatchObject({ status: 412, code: 'staleGeneration' })

        const stale = await problemOf(client.call('getPlatformContext'))
        expect(stale.problem.status).toBe(412)
    }),
)

linuxTest('A change whose body arrives after a supersede does not apply', () =>
    withPlatform(async ({ core, send }) => {
        const body = new TextEncoder().encode(JSON.stringify(notification))
        const half = Math.floor(body.length / 2)
        const rest = Promise.withResolvers<void>()
        const response = send('/platform/v1/notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': newIdempotencyKey() },
            // The headers pass the generation check; the rest of the body follows the supersede.
            body: new ReadableStream<Uint8Array>({
                async start(controller) {
                    controller.enqueue(body.subarray(0, half))
                    await rest.promise
                    controller.enqueue(body.subarray(half))
                    controller.close()
                },
            }),
            signal: AbortSignal.timeout(5_000),
        })
        let settled = false
        void response.then(
            () => (settled = true),
            () => (settled = true),
        )
        try {
            // Supersede only once the stub passed its first generation check and reads the body.
            const deadline = performance.now() + 3_000
            while (core.bodyReads() === 0 && !settled && performance.now() < deadline) {
                await Bun.sleep(5)
            }
            if (core.bodyReads() === 0) {
                // A request that ended early shows its own failure.
                if (settled) await response
                throw new Error('The stub did not start to read the request body')
            }
            core.supersede()
        } finally {
            // The paused body always finishes, also when the wait failed.
            rest.resolve()
        }
        const stale = await response
        expect(stale.status).toBe(412)
        expect(await stale.json()).toMatchObject({ status: 412, code: 'staleGeneration' })
        expect(core.notifications).toStrictEqual([])
    }),
)

linuxTest('A missing grant is not a stale generation', () =>
    withPlatform(async ({ client }) => {
        const change = { idempotencyKey: newIdempotencyKey(), body: notification }
        const denied = await problemOf(client.call('publishNotification', change))
        expect(denied.problem).toMatchObject({ status: 403, code: 'scopeDenied' })
        expect(denied.staleGeneration).toBe(false)
    }, []),
)

/** A core.sock stand-in whose handler decides every response, for transport edge cases. */
async function withRawCore(
    handler: (request: Request, attempt: number) => Response,
    run: (client: PlatformClient, attempts: () => number) => Promise<void>,
) {
    const directory = await mkdtemp('/tmp/rentnerproxy-raw-core-')
    const socket = join(directory, 'core.sock')
    let attempts = 0
    const server = Bun.serve({
        unix: socket,
        fetch: (request) => handler(request, (attempts += 1)),
    })
    try {
        const client = createPlatformClient({
            coreSocket: socket,
            coreAuthorization: 'Bearer ' + 'a'.repeat(43),
            installationId,
            generation: 1,
        })
        await run(client, () => attempts)
    } finally {
        await server.stop(true)
        await rm(directory, { recursive: true, force: true })
    }
}

linuxTest('A repeatable call is repeated when its response is lost while it arrives', async () => {
    const context = JSON.stringify(
        parseProtocolDocument('PlatformContext', {
            appId: app.id,
            installationId,
            generation: 1,
            runtimeProfile: app.requires.runtimeProfile,
            versions: { appProtocol: '1.1.0', platformApi: '1.1.0', uiBridge: '1.2.0' },
            capabilities: grants,
        }),
    )
    const head = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(context)}\r\n\r\n`
    const directory = await mkdtemp('/tmp/rentnerproxy-raw-core-')
    const socket = join(directory, 'core.sock')
    const answered = new Set<unknown>()
    let attempts = 0
    // A raw server, because a response stream that errors surfaces as an uncaught error in the
    // server. Here the connection ends after the first bytes of the body, as a real one would.
    const server = Bun.listen({
        unix: socket,
        socket: {
            data(connection) {
                if (answered.has(connection)) return
                answered.add(connection)
                attempts += 1
                connection.write(attempts === 1 ? head + context.slice(0, 9) : head + context)
                connection.end()
            },
        },
    })
    try {
        const client = createPlatformClient({
            coreSocket: socket,
            coreAuthorization: 'Bearer ' + 'a'.repeat(43),
            installationId,
            generation: 1,
        })
        expect(await client.call('getPlatformContext')).toMatchObject({ installationId })
        expect(attempts).toBe(2)
    } finally {
        server.stop(true)
        await rm(directory, { recursive: true, force: true })
    }
})

linuxTest('An oversized event never reaches the app and is not fetched again forever', () => {
    const data = JSON.stringify({ padding: 'x'.repeat(rpcLimits.maxJsonBytes) })
    return withRawCore(
        () =>
            new Response(`data: ${data}\n\n`, {
                headers: { 'Content-Type': 'text/event-stream' },
            }),
        async (client, attempts) => {
            const delivered: PlatformEvent[] = []
            const following = followPlatformEvents(client, {
                signal: AbortSignal.timeout(5_000),
                onEvent: (event) => {
                    delivered.push(event)
                },
                onResync: () => undefined,
            })
            await expect(following).rejects.toBeInstanceOf(PlatformEventError)
            expect(delivered).toStrictEqual([])
            expect(attempts()).toBe(1)
        },
    )
})

linuxTest('An event with invalid UTF-8 is final and never reaches the app', () => {
    const invalid = new Uint8Array([...new TextEncoder().encode('data: {"x":"'), 0xff, 0x22, 0x7d])
    return withRawCore(
        () =>
            new Response(new Blob([invalid, new TextEncoder().encode('\n\n')]), {
                headers: { 'Content-Type': 'text/event-stream' },
            }),
        async (client, attempts) => {
            const delivered: PlatformEvent[] = []
            const following = followPlatformEvents(client, {
                signal: AbortSignal.timeout(5_000),
                onEvent: (event) => {
                    delivered.push(event)
                },
                onResync: () => undefined,
            })
            await expect(following).rejects.toBeInstanceOf(PlatformEventError)
            expect(delivered).toStrictEqual([])
            expect(attempts()).toBe(1)
        },
    )
})

linuxTest('A reply that cannot be decoded is not requested again', () =>
    withRawCore(
        () =>
            new Response(new Uint8Array([0x7b, 0xff, 0x7d]), {
                headers: { 'Content-Type': 'application/json' },
            }),
        async (client, attempts) => {
            await expect(client.call('getPlatformContext')).rejects.toThrow()
            expect(attempts()).toBe(1)
        },
    ),
)

function eventFrame(cursor: string) {
    const event = {
        id: randomUUID(),
        cursor,
        type: 'appNotificationPublished',
        occurredAt: new Date().toISOString(),
        resourceId: installationId,
        payload: notification,
    }
    return `id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`
}

/** A body that sends each chunk separately, so the client reads them one by one. */
function streamOf(...chunks: (string | Uint8Array)[]) {
    const encoder = new TextEncoder()
    const queue = [...chunks]
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            const chunk = queue.shift()
            if (chunk === undefined) return controller.close()
            controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
            if (queue.length > 0) await Bun.sleep(50)
        },
    })
}

const eventStream = { 'Content-Type': 'text/event-stream' }

async function followOnce(client: PlatformClient) {
    const delivered: PlatformEvent[] = []
    const error = await followPlatformEvents(client, {
        signal: AbortSignal.timeout(5_000),
        onEvent: (event) => {
            delivered.push(event)
        },
        onResync: () => undefined,
    }).then(
        () => undefined,
        (rejection: unknown) => rejection,
    )
    return { delivered, error }
}

linuxTest('An undecodable subscription reply is final', () =>
    withRawCore(
        () =>
            new Response(new Uint8Array([0x7b, 0xff, 0x7d]), {
                status: 500,
                headers: { 'Content-Type': 'application/json' },
            }),
        async (client, attempts) => {
            const { error } = await followOnce(client)
            expect(error).toBeInstanceOf(PlatformResponseError)
            expect(attempts()).toBe(1)
        },
    ),
)

linuxTest('An event at the size limit is accepted however its line is split', async () => {
    const value = JSON.stringify({ padding: 'x'.repeat(rpcLimits.maxJsonBytes - 14) })
    expect(Buffer.byteLength(value)).toBe(rpcLimits.maxJsonBytes)
    for (const chunks of [
        [`data: ${value}\n\n`],
        [`data: ${value.slice(0, -3)}`, `${value.slice(-3)}\r\n\r\n`],
    ]) {
        await withRawCore(
            () => new Response(streamOf(...chunks), { headers: eventStream }),
            async (client) => {
                // The size check accepts it; the contract then rejects the padding document.
                const { error } = await followOnce(client)
                expect(error).toBeInstanceOf(ContractError)
            },
        )
    }
})

linuxTest('A stream that ends inside a UTF-8 sequence is final', () =>
    withRawCore(
        () =>
            new Response(streamOf('data: {"x":"', new Uint8Array([0xc3])), {
                headers: eventStream,
            }),
        async (client, attempts) => {
            const { delivered, error } = await followOnce(client)
            expect(error).toBeInstanceOf(PlatformEventError)
            expect(delivered).toStrictEqual([])
            expect(attempts()).toBe(1)
        },
    ),
)

linuxTest('A cancelled follower starts no callback for a buffered event', () =>
    withRawCore(
        () =>
            new Response(streamOf(eventFrame('cursor-1') + eventFrame('cursor-2')), {
                headers: eventStream,
            }),
        async (client) => {
            const controller = new AbortController()
            const delivered: string[] = []
            await followPlatformEvents(client, {
                signal: controller.signal,
                onEvent: (event) => {
                    delivered.push(event.cursor)
                    controller.abort()
                },
                onResync: () => undefined,
            })
            expect(delivered).toStrictEqual(['cursor-1'])
        },
    ),
)

linuxTest('Event lines end with CR, LF or CRLF, however the chunks split', async () => {
    const lf = eventFrame('cursor-1') + eventFrame('cursor-2')
    const cr = lf.replaceAll('\n', '\r')
    const crlf = lf.replaceAll('\n', '\r\n')
    const middle = crlf.indexOf('\r\n\r\n') + 3
    const variants = [
        [lf],
        [cr],
        // A CR at the end of a chunk waits for the next chunk to tell CR from CRLF.
        cr.split(/(?<=\r)/u),
        [crlf],
        crlf.split(/(?<=\r)/u),
        [crlf.slice(0, middle), crlf.slice(middle)],
    ]
    for (const chunks of variants) {
        await withRawCore(
            () => new Response(streamOf(...chunks), { headers: eventStream }),
            async (client) => {
                const controller = new AbortController()
                const delivered: string[] = []
                await followPlatformEvents(client, {
                    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
                    onEvent: (event) => {
                        delivered.push(event.cursor)
                        if (delivered.length === 2) controller.abort()
                    },
                    onResync: () => undefined,
                })
                expect(delivered).toStrictEqual(['cursor-1', 'cursor-2'])
            },
        )
    }
})

/** A body that stays open: the test sends chunks when it wants and closes it at the end. */
function openStream() {
    const encoder = new TextEncoder()
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const stream = new ReadableStream<Uint8Array>({
        start(started) {
            controller = started
        },
    })
    return {
        stream,
        send: (chunk: string) => controller?.enqueue(encoder.encode(chunk)),
        close: () => controller?.close(),
    }
}

linuxTest('Events are delivered on an open stream without waiting for more bytes', async () => {
    const body = openStream()
    await withRawCore(
        () => new Response(body.stream, { headers: eventStream }),
        async (client) => {
            const controller = new AbortController()
            const delivered: string[] = []
            const waiters: (() => void)[] = []
            const next = async (count: number) => {
                const deadline = Date.now() + 2_000
                while (delivered.length < count && Date.now() < deadline) {
                    await new Promise<void>((resolve) => {
                        waiters.push(resolve)
                        setTimeout(resolve, 50)
                    })
                }
            }
            const following = followPlatformEvents(client, {
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
                onEvent: (event) => {
                    delivered.push(event.cursor)
                    for (const wake of waiters.splice(0)) wake()
                },
                onResync: () => undefined,
            })
            try {
                // A CR-only event ends with a CR that no LF follows: it is complete at once.
                body.send(eventFrame('cursor-1').replaceAll('\n', '\r'))
                await next(1)
                expect(delivered).toStrictEqual(['cursor-1'])

                // One event whose data lines are joined: an extra blank line would split it into
                // two invalid halves. The CRLF is split after each CR, so each LF comes later.
                const json = JSON.stringify({
                    id: randomUUID(),
                    cursor: 'cursor-2',
                    type: 'appNotificationPublished',
                    occurredAt: new Date().toISOString(),
                    resourceId: installationId,
                    payload: notification,
                })
                const split = json.indexOf(',') + 1
                for (const chunk of [
                    `data: ${json.slice(0, split)}\r`,
                    `\ndata: ${json.slice(split)}\r`,
                    '\n\r',
                    '\n',
                ]) {
                    body.send(chunk)
                    await Bun.sleep(30)
                }
                await next(2)
                expect(delivered).toStrictEqual(['cursor-1', 'cursor-2'])
            } finally {
                controller.abort()
                body.close()
            }
            await following
        },
    )
})
