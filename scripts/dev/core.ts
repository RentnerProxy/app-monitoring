import { randomUUID, timingSafeEqual } from 'node:crypto'

import {
    httpOperations,
    parseProtocolDocument,
    rpcLimits,
    type HttpOperationName,
    type ProtocolDocument,
} from '@rentnerproxy/app-contracts'

import { hasJsonContentType, readJson } from '../../src/server/json.ts'
import {
    abortHandoff,
    beginHandoff,
    commitHandoff,
    createDevPlatformState,
    handoffStatus,
    readHandoffPart,
    refuseHandoff,
    removeHostIncidents,
    setIncident,
    type DevPlatformState,
} from './platform-state.ts'

type PlatformContext = ProtocolDocument<'PlatformContext'>
interface DurableChange {
    operation: ProtocolDocument<'Operation'>
    change: ProtocolDocument<'OwnedProxyHostChange'>
}

/** A proxy host the stub lists, as the platform lists it to an app with the probe.v2 grant. */
export interface DevHost {
    id: string
    hostname: string
    enabled?: boolean
    domains?: string[]
    revision?: string
    probeRevision?: string
}

interface DevProbe {
    hostId: string
    domain: string
    timeoutMs: number
}

/** Answer one probe with a full outcome, or undefined for a healthy 200 response in 12 ms. */
export type DevProbeScript = (probe: DevProbe, host: DevHost) => Record<string, unknown> | undefined

interface DevCoreOptions {
    socket: string
    credential: string
    context: PlatformContext
    rejectContext?: boolean
    hosts?: readonly DevHost[]
    probe?: DevProbeScript
    /**
     * Who owns built-in monitoring and what the app incidents did. Pass the state of an earlier
     * stub to simulate a restart of the app against the same platform.
     */
    state?: DevPlatformState
}

interface Route {
    name: HttpOperationName
    parameter: string | undefined
    idempotencyKey: string | undefined
    body: unknown
}

const routes = (
    Object.entries(httpOperations) as [
        HttpOperationName,
        (typeof httpOperations)[HttpOperationName],
    ][]
).filter(([, { socket }]) => socket === 'core.sock')
// Manifest capabilities the stub requires. It grants support capabilities such as events itself.
const requiredCapabilities: Partial<Record<HttpOperationName, string>> = {
    listProxyHosts: 'proxy.hosts.read.v1',
    probeUpstreams: 'diagnostics.upstream.probe.v2',
    updateOwnedProxyHost: 'proxy.hosts.manage-owned.v1',
    publishNotification: 'notifications.publish.v1',
    setIncident: 'notifications.incidents.manage.v1',
}
const encoder = new TextEncoder()

function problem(status: number, code: string, title: string) {
    return Response.json(
        { type: 'urn:rentnerproxy:problem:' + code, title, status, code, requestId: randomUUID() },
        { status, headers: { 'Content-Type': 'application/problem+json' } },
    )
}

const noContent = () => new Response(null, { status: 204 })

function match(method: string, pathname: string) {
    for (const [name, operation] of routes) {
        if (operation.method !== method) continue
        if (!('pathParameter' in operation)) {
            if (pathname === operation.path) return { name, operation, parameter: undefined }
            continue
        }
        const [prefix = '', suffix = ''] = operation.path.split(/\{\w+\}/u)
        const parameter = pathname.slice(prefix.length, pathname.length - suffix.length)
        if (
            pathname.startsWith(prefix) &&
            pathname.endsWith(suffix) &&
            /^[^/]+$/u.test(parameter)
        ) {
            return { name, operation, parameter }
        }
    }
}

/** Simulate the core.sock platform API of one installation generation from the published contract. */
export function startDevCore({
    socket,
    credential,
    context,
    rejectContext = false,
    hosts: seeded = [],
    probe: script,
    state = createDevPlatformState(),
}: DevCoreOptions) {
    const authorization = Buffer.from('Bearer ' + credential)
    // The platform sends offered and refused only to an app that negotiated platform API 1.1.0.
    const reportsAvailability = Bun.semver.satisfies(context.versions.platformApi, '>=1.1.0')
    // Receipts of durable operations live as long as the operations: both are process-local.
    // The incident receipts are part of the platform state and survive a restart of the app.
    const receipts = new Map<string, { fingerprint: string; reply: () => Response }>()
    const operations = new Map<string, DurableChange>()
    const hosts = new Map<string, { id: string; revision: string; hostname: string }>()
    const listed = new Map<string, DevHost>(seeded.map((host) => [host.id, host]))
    const probes: DevProbe[][] = []
    let probeScript = script
    const notifications: unknown[] = []
    const auditEvents: unknown[] = []
    const retained: { sequence: number; frame: Uint8Array }[] = []
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
    let sequence = 0
    let floor = 0
    let contextCalls = 0
    let bodyReads = 0
    let superseded = false
    let dropNextResponse = false

    function granted(id: string) {
        return context.capabilities.some((capability) => capability.id === id)
    }

    function publishEvent(type: string, resourceId: string, fields?: object) {
        sequence += 1
        const event = {
            id: randomUUID(),
            cursor: 'cursor-' + sequence,
            type,
            occurredAt: new Date().toISOString(),
            resourceId,
            ...fields,
        }
        const frame = encoder.encode(`id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`)
        retained.push({ sequence, frame })
        for (const stream of streams) {
            try {
                stream.enqueue(frame)
            } catch {
                streams.delete(stream)
            }
        }
    }

    function closeStreams() {
        for (const stream of streams) {
            try {
                stream.close()
            } catch {
                // The subscriber already disconnected.
            }
        }
        streams.clear()
    }

    /** Apply a change once per idempotency key and replay its reply for the same input. */
    function once(route: Route, apply: () => () => Response) {
        const id = route.name + ':' + route.idempotencyKey
        const fingerprint = JSON.stringify([route.parameter, route.body])
        const receipt = receipts.get(id)
        if (receipt && receipt.fingerprint !== fingerprint) {
            return problem(409, 'conflict', 'App operation conflicts with current state.')
        }
        const reply = receipt?.reply ?? apply()
        receipts.set(id, { fingerprint, reply })
        if (!receipt && dropNextResponse) {
            dropNextResponse = false
            return problem(503, 'platformUnavailable', 'Service Unavailable')
        }
        return reply()
    }

    /** Bind a begin or commit key to its input, as the platform does: another input conflicts. */
    function keyed(route: Route, input: readonly string[], apply: () => Response) {
        const id = route.name + ':' + route.idempotencyKey
        const fingerprint = JSON.stringify(input)
        const bound = state.handoff.keys.get(id)
        if (bound !== undefined && bound !== fingerprint) {
            return problem(409, 'idempotencyConflict', 'Idempotency key was reused.')
        }
        const response = apply()
        if (response.ok) state.handoff.keys.set(id, fingerprint)
        return response
    }

    /** Advance accepted work one step per read, like a platform worker would. */
    function advance(entry: DurableChange) {
        const { operation, change } = entry
        if (operation.status === 'accepted') {
            entry.operation = { id: operation.id, status: 'running' }
            return
        }
        if (operation.status !== 'running') return
        const current = hosts.get(change.hostId)
        if ((current?.revision ?? null) !== change.expectedRevision) {
            const code = 'hostRevisionConflict'
            const title = 'Proxy host changed before its apply'
            const failure = { type: 'urn:rentnerproxy:problem:' + code, title, status: 409, code }
            entry.operation = {
                id: operation.id,
                status: 'failed',
                problem: { ...failure, requestId: randomUUID() },
            }
            return
        }
        const revision = randomUUID()
        if (change.action === 'remove') hosts.delete(change.hostId)
        else hosts.set(change.hostId, { id: change.hostId, revision, hostname: change.hostname })
        const type =
            change.action === 'remove'
                ? 'proxyHostRemoved'
                : current
                  ? 'proxyHostUpdated'
                  : 'proxyHostCreated'
        publishEvent(type, change.hostId, { revision })
        entry.operation = { id: operation.id, status: 'succeeded' }
    }

    function subscribe(cursor: string | null) {
        const position = cursor === null ? floor : Number(/^cursor-([1-9]\d*)$/u.exec(cursor)?.[1])
        if (!(position >= floor && position <= sequence)) {
            return problem(410, 'cursorExpired', 'Resynchronize authorized app state.')
        }
        let opened: ReadableStreamDefaultController<Uint8Array> | undefined
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                opened = controller
                controller.enqueue(encoder.encode(': connected\n\n'))
                for (const event of retained) {
                    if (event.sequence > position) controller.enqueue(event.frame)
                }
                streams.add(controller)
            },
            cancel() {
                if (opened) streams.delete(opened)
            },
        })
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    }

    function dispatch(route: Route, request: Request): Response {
        const { name, parameter = '', body } = route
        switch (name) {
            case 'getPlatformContext':
                if (rejectContext) {
                    return problem(403, 'installationContextRejected', 'Forbidden')
                }
                contextCalls += 1
                return Response.json(context)
            case 'checkAuthorization': {
                const { capability, resourceId } = parseProtocolDocument(
                    'AuthorizationRequest',
                    body,
                )
                const allowed =
                    granted(capability.id) &&
                    (capability.scope !== 'installation' || resourceId === context.installationId)
                return Response.json({ allowed })
            }
            case 'listProxyHosts': {
                const { limit, cursor } = parseProtocolDocument('ProxyHostQuery', body)
                const all = [
                    ...hosts.values(),
                    ...[...listed.values()].map((host) => ({
                        id: host.id,
                        revision: host.revision ?? 'r1',
                        hostname: host.hostname,
                        enabled: host.enabled ?? true,
                        domains: host.domains ?? [host.hostname],
                        probeRevision: host.probeRevision ?? 'a'.repeat(64),
                    })),
                ].toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
                const page = all.filter((host) => cursor === undefined || host.id > cursor)
                const items = page.slice(0, limit)
                return Response.json({
                    hosts: items,
                    ...(page.length > limit && { nextCursor: items.at(-1)?.id }),
                })
            }
            case 'probeUpstreams': {
                const { probes: requested } = parseProtocolDocument('UpstreamProbeBatch', body)
                probes.push(requested.map((entry) => ({ ...entry })))
                return Response.json({
                    results: requested.map((entry) => {
                        const host = listed.get(entry.hostId)
                        const base = { hostId: entry.hostId, domain: entry.domain }
                        if (!host) return { outcome: 'hostRemoved', ...base }
                        if (host.enabled === false) return { outcome: 'hostDisabled', ...base }
                        if (!(host.domains ?? [host.hostname]).includes(entry.domain)) {
                            return { outcome: 'domainNotFound', ...base }
                        }
                        return {
                            ...base,
                            ...(probeScript?.(entry, host) ?? {
                                outcome: 'probed',
                                probeRevision: host.probeRevision ?? 'a'.repeat(64),
                                durationMs: 12,
                                httpStatus: 200,
                                failure: null,
                            }),
                        }
                    }),
                })
            }
            case 'publishNotification':
            case 'recordAuditEvent':
                return once(route, () => {
                    const notification = name === 'publishNotification'
                    ;(notification ? notifications : auditEvents).push(body)
                    const type = notification ? 'appNotificationPublished' : 'appAuditRecorded'
                    publishEvent(type, context.installationId, { payload: body })
                    return noContent
                })
            case 'getLegacyHandoff':
                return Response.json(handoffStatus(state, reportsAvailability))
            case 'beginLegacyHandoff':
                return keyed(route, [parameter], () => {
                    const status = beginHandoff(state, reportsAvailability)
                    return status
                        ? Response.json(status)
                        : problem(404, 'notFound', 'App resource is unavailable.')
                })
            case 'readLegacyHandoffPart': {
                const { digest, sequence } = parseProtocolDocument('LegacyHandoffPartRequest', body)
                const part = readHandoffPart(state, digest, sequence)
                if (part === 'missing') {
                    return problem(404, 'notFound', 'App resource is unavailable.')
                }
                if (part === 'conflict') return problem(409, 'conflict', 'The export was replaced.')
                return Response.json(part)
            }
            case 'commitLegacyHandoff': {
                const { digest } = parseProtocolDocument('LegacyHandoffCommit', body)
                return keyed(route, [parameter, digest], () => {
                    const status = commitHandoff(state, digest, reportsAvailability)
                    if (status === 'missing') {
                        return problem(404, 'notFound', 'App resource is unavailable.')
                    }
                    if (status === 'conflict') return problem(409, 'conflict', 'Another export.')
                    return Response.json(status)
                })
            }
            case 'abortLegacyHandoff': {
                const { digest, reason, detail } = parseProtocolDocument('LegacyHandoffAbort', body)
                // The key binds the whole input: the same key with another reason or detail conflicts.
                return keyed(route, [parameter, digest, reason, detail ?? ''], () => {
                    const result = refuseHandoff(state, { digest, reason, detail })
                    if (result === 'committed') {
                        return problem(
                            409,
                            'handoffCommitted',
                            'The legacy handoff is already committed.',
                        )
                    }
                    if (result === 'conflict') return problem(409, 'conflict', 'Another export.')
                    return Response.json(handoffStatus(state, reportsAvailability))
                })
            }
            case 'setIncident': {
                const change = parseProtocolDocument('AppIncidentChange', body)
                const id = name + ':' + route.idempotencyKey
                const fingerprint = JSON.stringify([parameter, change])
                const receipt = state.receipts.get(id)
                if (receipt) {
                    return receipt.fingerprint === fingerprint
                        ? receipt.reply()
                        : problem(409, 'idempotencyConflict', 'Idempotency key was reused.')
                }
                const result = setIncident(
                    state,
                    parameter,
                    change,
                    (hostId) => listed.has(hostId) || hosts.has(hostId),
                )
                if (!result.ok) return problem(result.status, result.code, result.title)
                // Nothing is recorded while notifications are paused, so a repeat applies later.
                if (!state.notificationsPaused) {
                    state.receipts.set(id, { fingerprint, reply: noContent })
                }
                if (dropNextResponse) {
                    dropNextResponse = false
                    return problem(503, 'platformUnavailable', 'Service Unavailable')
                }
                return noContent()
            }
            case 'updateOwnedProxyHost':
                return once(route, () => {
                    const entry: DurableChange = {
                        operation: { id: randomUUID(), status: 'accepted' },
                        change: parseProtocolDocument('OwnedProxyHostChange', body),
                    }
                    operations.set(entry.operation.id, entry)
                    // A retry replays the original reply, not the operation's later state.
                    const accepted = { ...entry.operation }
                    return () => Response.json(accepted, { status: 202 })
                })
            case 'getOperation':
            case 'cancelOperation': {
                const entry = operations.get(parameter)
                if (!entry) return problem(404, 'notFound', 'App resource is unavailable.')
                if (name === 'getOperation') {
                    advance(entry)
                    return Response.json(entry.operation)
                }
                return once(route, () => {
                    if (entry.operation.status === 'accepted') {
                        entry.operation = { id: entry.operation.id, status: 'cancelled' }
                    }
                    const reply = { ...entry.operation }
                    return () => Response.json(reply, { status: 202 })
                })
            }
            case 'subscribeToEvents':
                return subscribe(request.headers.get('Last-Event-ID'))
            default:
                return problem(501, 'notImplemented', 'Not simulated by the local Platform stub')
        }
    }

    const server = Bun.serve({
        unix: socket,
        development: false,
        maxRequestBodySize: rpcLimits.maxJsonBytes,
        async fetch(request) {
            const presented = Buffer.from(request.headers.get('Authorization') ?? '')
            if (
                presented.length !== authorization.length ||
                !timingSafeEqual(presented, authorization)
            ) {
                return problem(401, 'appCredentialRejected', 'Unauthorized')
            }
            if (
                request.headers.get('X-App-Installation') !== context.installationId ||
                request.headers.get('X-App-Generation') !== String(context.generation)
            ) {
                return problem(403, 'installationContextRejected', 'Forbidden')
            }
            if (superseded) {
                return problem(412, 'staleGeneration', 'A newer app generation replaced this one.')
            }
            const { pathname, search } = new URL(request.url)
            const found = search ? undefined : match(request.method, pathname)
            if (!found) return problem(404, 'operationNotFound', 'Not Found')
            const { name, operation, parameter } = found
            const required = requiredCapabilities[name]
            if (required && !granted(required)) {
                return problem(403, 'scopeDenied', 'App operation is outside the current grant.')
            }
            state.calls.set(name, (state.calls.get(name) ?? 0) + 1)
            const sentKey = request.headers.get('Idempotency-Key')
            if (sentKey !== null) state.keysSeen.push({ operation: name, key: sentKey })
            const fault = state.faults.find(
                (candidate) => candidate.operation === name && candidate.remaining > 0,
            )
            if (fault) {
                if (fault.skip > 0) fault.skip -= 1
                else {
                    fault.remaining -= 1
                    return problem(fault.status, fault.code, 'Injected failure')
                }
            }
            const idempotencyKey = request.headers.get('Idempotency-Key') ?? undefined
            let body: unknown
            try {
                if (parameter !== undefined) parseProtocolDocument('RecordId', parameter)
                if ('idempotencyKey' in operation) parseProtocolDocument('RecordId', idempotencyKey)
                if ('request' in operation) {
                    if (!request.body || !hasJsonContentType(request.headers)) throw new Error()
                    bodyReads += 1
                    body = parseProtocolDocument(
                        operation.request,
                        await readJson(request.body, rpcLimits.maxJsonBytes),
                    )
                }
            } catch {
                return problem(400, 'invalidRequest', 'Invalid App API request.')
            }
            // A newer generation may have replaced this one while the body arrived.
            if (superseded) {
                return problem(412, 'staleGeneration', 'A newer app generation replaced this one.')
            }
            return dispatch({ name, parameter, idempotencyKey, body }, request)
        },
    })

    return {
        contextCalls: () => contextCalls,
        /** How many requests passed the generation check and started to read their body. */
        bodyReads: () => bodyReads,
        notifications: notifications as readonly unknown[],
        auditEvents: auditEvents as readonly unknown[],
        publishEvent,
        /** The probe batches the app sent, in order. */
        probes: probes as readonly (readonly DevProbe[])[],
        /** Add or replace a listed host. */
        setHost(host: DevHost) {
            listed.set(host.id, host)
        },
        removeHost(id: string) {
            listed.delete(id)
            removeHostIncidents(state, id)
        },
        /** The grant stops covering a host that still exists: its incidents are not touched. */
        unlistHost(id: string) {
            listed.delete(id)
        },
        /** The platform state that outlives this stub: handoff, incidents and what they notified. */
        state,
        /** The domain returns to the platform, as when the installation is removed. */
        abortHandoff() {
            abortHandoff(state)
        },
        /** Fail calls of an operation with a problem, after letting some calls through. */
        failOperation(
            operation: HttpOperationName,
            { status = 503, code = 'platformUnavailable', times = 1, skip = 0 } = {},
        ) {
            state.faults.push({ operation, status, code, skip, remaining: times })
        },
        /** Notifications are paused after a restore: the platform keeps no open incident. */
        setNotificationsPaused(paused: boolean) {
            state.notificationsPaused = paused
            if (paused) state.incidents.clear()
        },
        /** Replace how probes are answered. */
        setProbe(next: DevProbeScript | undefined) {
            probeScript = next
        },
        /** Answer the next new idempotent change with 503 after applying it, like a lost response. */
        dropNextResponse() {
            dropNextResponse = true
        },
        /** Drop retained events so older cursors expire (410). */
        expireEvents() {
            floor = sequence
            retained.length = 0
        },
        /** Replace this generation: open streams close and later requests get 412. */
        supersede() {
            superseded = true
            closeStreams()
        },
        async stop() {
            closeStreams()
            await server.stop(true)
        },
    }
}
