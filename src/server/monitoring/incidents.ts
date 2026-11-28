import { setTimeout as delay } from 'node:timers/promises'

import type { SQL } from 'bun'

import { PlatformApiError } from '../platform-client.ts'
import type { IncidentChange, PlatformPorts } from './platform.ts'

/** The incident category of the manifest that every outage of a host belongs to. */
export const incidentCategory = 'host-availability'

/** The state an outage asserts at the platform. */
export type IncidentState = 'open' | 'resolved'

export interface OutboxEntry {
    incidentId: string
    hostId: string
    failureCode: string
    continuation: boolean
    desired: IncidentState
    delivered: IncidentState | null
    blocked: 'conflict' | 'host_unavailable' | null
    attempts: number
}

/** The reason of an outage in plain words for the notification. It never contains a link. */
const reasons: Record<string, string> = {
    unexpected_status: 'The upstream answered with an unexpected status.',
    upstream_unreachable: 'The upstream could not be reached.',
    upstream_timeout: 'The upstream did not answer in time.',
    upstream_dns_failed: 'The name of the upstream could not be resolved.',
    tls_failed: 'The secure connection to the upstream failed.',
}

/**
 * The change that opens an outage. It depends on the outage alone and never on the current host
 * name, so the same idempotency key always carries the same change, whenever it is repeated.
 */
export function openChange(entry: Pick<OutboxEntry, 'hostId' | 'failureCode'>): IncidentChange {
    return {
        status: 'open',
        category: incidentCategory,
        severity: 'error',
        title: 'Host unavailable',
        message: reasons[entry.failureCode] ?? 'The host did not answer as expected.',
        resourceId: entry.hostId,
    }
}

/** One key per incident and state: a repeated assertion reuses it, a later state has its own. */
export function idempotencyKey(incidentId: string, state: IncidentState) {
    return `${incidentId}-${state}`
}

export interface OutboxStore {
    /** Entries that owe the platform a state, oldest first, continued outages before others. */
    due(limit: number, reassertAfterMs: number): Promise<OutboxEntry[]>
    /** The platform holds this state now. A resolved state is never taken back. */
    delivered(incidentId: string, state: IncidentState): Promise<void>
    /** Try again after the delay, with one more failed attempt on record. */
    postpone(incidentId: string, delayMs: number): Promise<void>
    /** The platform will not take the open state: stop sending it. */
    block(incidentId: string, reason: 'conflict' | 'host_unavailable'): Promise<void>
    /** Whether no listing of the grant contains the host: it was removed, or the grant ended. */
    hostGone(hostId: string): Promise<boolean>
    /** When the next entry is due, as epoch milliseconds. */
    nextDueAt(): Promise<number | null>
    /** Forget entries that were settled a long time ago. */
    prune(): Promise<void>
}

const settledDays = 7

export function createOutboxStore(sql: SQL): OutboxStore {
    return {
        async due(limit, reassertAfterMs) {
            const rows = await sql`
                SELECT incident_id, host_id, failure_code, continuation, desired, delivered,
                    blocked, attempts
                FROM app.incident_outbox
                WHERE (delivered IS DISTINCT FROM desired
                        AND next_attempt_at <= clock_timestamp())
                    OR (desired = 'open' AND delivered = 'open' AND blocked IS NULL
                        AND asserted_at <= clock_timestamp()
                            - ${reassertAfterMs} * interval '1 millisecond')
                ORDER BY continuation DESC, created_at, incident_id
                LIMIT ${limit}`
            return (rows as Record<string, unknown>[]).map((row): OutboxEntry => ({
                incidentId: String(row.incident_id),
                hostId: String(row.host_id),
                failureCode: String(row.failure_code),
                continuation: row.continuation === true,
                desired: row.desired as IncidentState,
                delivered: (row.delivered as IncidentState | null) ?? null,
                blocked: (row.blocked as OutboxEntry['blocked']) ?? null,
                attempts: Number(row.attempts),
            }))
        },

        async delivered(incidentId, state) {
            await sql`
                UPDATE app.incident_outbox
                SET delivered = ${state}, attempts = 0, asserted_at = clock_timestamp(),
                    updated_at = clock_timestamp()
                WHERE incident_id = ${incidentId}::uuid AND delivered IS DISTINCT FROM 'resolved'`
        },

        async postpone(incidentId, delayMs) {
            await sql`
                UPDATE app.incident_outbox
                SET attempts = attempts + 1, updated_at = clock_timestamp(),
                    next_attempt_at = clock_timestamp() + ${Math.round(delayMs)} * interval '1 millisecond'
                WHERE incident_id = ${incidentId}::uuid`
        },

        async block(incidentId, reason) {
            // A conflict means that the platform holds the key open for another host or category:
            // it counts as delivered, so that the end is still sent and closes that incident.
            await sql`
                UPDATE app.incident_outbox
                SET blocked = ${reason}, attempts = 0, updated_at = clock_timestamp(),
                    delivered = CASE WHEN ${reason} = 'conflict' THEN 'open' ELSE delivered END
                WHERE incident_id = ${incidentId}::uuid AND delivered IS DISTINCT FROM 'resolved'`
        },

        async hostGone(hostId) {
            const [row] = await sql`
                SELECT EXISTS (
                    SELECT 1 FROM app.proxy_hosts WHERE host_id = ${hostId} AND missing_since IS NULL
                ) AS listed`
            return row?.listed !== true
        },

        async nextDueAt() {
            const [row] = await sql`
                SELECT floor(extract(epoch FROM min(next_attempt_at)) * 1000)::float8 AS due
                FROM app.incident_outbox WHERE delivered IS DISTINCT FROM desired`
            return typeof row?.due === 'number' ? row.due : null
        },

        async prune() {
            await sql`
                DELETE FROM app.incident_outbox
                WHERE incident_id IN (
                    SELECT incident_id FROM app.incident_outbox
                    WHERE delivered IS NOT DISTINCT FROM desired AND desired = 'resolved'
                        AND updated_at < clock_timestamp() - ${settledDays} * interval '1 day'
                    LIMIT 1000
                )`
        },
    }
}

export const publisherLimits = {
    batchSize: 50,
    /** An open outage is asserted again this often: the platform keeps none while it pauses notifications. */
    reassertMs: 300_000,
    idleWaitMs: 2_000,
    retryMinMs: 2_000,
    retryMaxMs: 300_000,
    /** A host the grant does not cover may be listed again soon. */
    hostPendingMs: 60_000,
    pruneIntervalMs: 3_600_000,
} as const

export interface PublisherDeps {
    store: OutboxStore
    ports: Pick<PlatformPorts, 'setIncident'>
    log?: (event: string, detail?: Record<string, unknown>) => void
    sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>
    random?: () => number
    limits?: { [Name in keyof typeof publisherLimits]?: number }
}

function describe(error: unknown) {
    if (error instanceof PlatformApiError) return `${error.problem.status} ${error.problem.code}`
    return error instanceof Error ? error.name : 'unknown'
}

/**
 * Assert each outage to the platform's notifications through `SetIncident`, once the app owns
 * monitoring. The incident key is the outage ID, so an exported open outage is recognized as the
 * continuation of the built-in one, and every state has its own idempotency key: a restart, a lost
 * response or a second process repeats a request the platform already applied and notifies
 * nobody again. The entries are durable; whatever the platform could not take stays due.
 */
export function createIncidentPublisher(deps: PublisherDeps) {
    const { store, ports } = deps
    const log = deps.log ?? (() => undefined)
    const limits = { ...publisherLimits, ...deps.limits }
    const random = deps.random ?? Math.random
    const sleep =
        deps.sleep ??
        ((milliseconds: number, signal: AbortSignal) =>
            delay(milliseconds, undefined, { signal }).catch(() => undefined))
    const controller = new AbortController()
    const { signal } = controller
    let loop: Promise<void> | undefined
    let stopped = false
    let wakeUp: (() => void) | undefined
    let lastPrune = Number.NEGATIVE_INFINITY

    function retryDelay(attempts: number) {
        const ceiling = Math.min(limits.retryMaxMs, limits.retryMinMs * 2 ** Math.min(attempts, 16))
        return Math.round(ceiling * (0.5 + 0.5 * random()))
    }

    /** The states to send for an entry, in order. */
    function plan(entry: OutboxEntry): IncidentState[] {
        if (entry.desired === 'open') return ['open']
        // An outage that ended before the platform heard of it is still announced, then ended.
        return entry.delivered === null && entry.blocked === null
            ? ['open', 'resolved']
            : ['resolved']
    }

    /** Send what one entry owes. Returns false when the process has to stop. */
    async function deliver(entry: OutboxEntry): Promise<boolean> {
        if (entry.blocked === 'host_unavailable') {
            // The host is gone: nothing can be told, and nothing can observe it recover.
            await store.delivered(entry.incidentId, entry.desired)
            return true
        }
        for (const state of plan(entry)) {
            const change: IncidentChange =
                state === 'open' ? openChange(entry) : { status: 'resolved' }
            try {
                // oxlint-disable-next-line no-await-in-loop -- The states of one outage go in order.
                await ports.setIncident(
                    entry.incidentId,
                    idempotencyKey(entry.incidentId, state),
                    change,
                    signal,
                )
                // oxlint-disable-next-line no-await-in-loop -- Recorded before the next state.
                await store.delivered(entry.incidentId, state)
            } catch (error) {
                if (signal.aborted) return false
                if (error instanceof PlatformApiError) {
                    if (error.staleGeneration) {
                        stopped = true
                        controller.abort()
                        log('generation.stale')
                        return false
                    }
                    const { status, code } = error.problem
                    if (status === 409 && code === 'incidentContinuationConflict') {
                        // The platform keeps this continuation with its first host and category.
                        // It is not ours to move: end it when the outage ends, and say so once.
                        log('incident.conflict', { code })
                        // oxlint-disable-next-line no-await-in-loop -- The block ends this entry.
                        await store.block(entry.incidentId, 'conflict')
                        return true
                    }
                    if (status === 409 && code === 'idempotencyConflict') {
                        // The platform recorded this state under the key with other content once:
                        // it holds the state, and repeating it cannot change that.
                        log('incident.keyReused', { code })
                        // oxlint-disable-next-line no-await-in-loop -- Recorded before the next state.
                        await store.delivered(entry.incidentId, state)
                        continue
                    }
                    if (status === 404 && state === 'open') {
                        // oxlint-disable-next-line no-await-in-loop -- The answer ends this entry.
                        if (await store.hostGone(entry.hostId)) {
                            log('incident.hostRemoved')
                            // oxlint-disable-next-line no-await-in-loop -- The block ends this entry.
                            await store.block(entry.incidentId, 'host_unavailable')
                            return true
                        }
                        // oxlint-disable-next-line no-await-in-loop -- The answer ends this entry.
                        await store.postpone(entry.incidentId, limits.hostPendingMs)
                        return true
                    }
                }
                const pauseMs = retryDelay(entry.attempts)
                log('incident.failed', { reason: describe(error), pauseMs })
                // oxlint-disable-next-line no-await-in-loop -- The failure ends this entry.
                await store.postpone(entry.incidentId, pauseMs)
                return true
            }
        }
        return true
    }

    async function pass() {
        const entries = await store.due(limits.batchSize, limits.reassertMs)
        for (const entry of entries) {
            if (stopped || signal.aborted) return
            // oxlint-disable-next-line no-await-in-loop -- Entries go one at a time, in order.
            if (!(await deliver(entry))) return
        }
        if (Date.now() - lastPrune >= limits.pruneIntervalMs) {
            lastPrune = Date.now()
            await store.prune()
        }
    }

    async function wait() {
        let milliseconds: number = limits.idleWaitMs
        try {
            const due = await store.nextDueAt()
            if (due !== null) milliseconds = Math.max(0, Math.min(milliseconds, due - Date.now()))
        } catch {
            // Storage is unavailable: look again after the idle wait.
        }
        const sleeping = new AbortController()
        wakeUp = () => sleeping.abort()
        await sleep(Math.max(100, milliseconds), AbortSignal.any([signal, sleeping.signal]))
        wakeUp = undefined
    }

    async function run() {
        while (!stopped && !signal.aborted) {
            try {
                await pass()
            } catch (error) {
                if (signal.aborted) break
                log('incident.pass.failed', { reason: describe(error) })
            }
            if (stopped || signal.aborted) break
            await wait()
        }
    }

    return {
        pass,
        wake() {
            wakeUp?.()
        },
        /** Start once the app owns monitoring; repeating it changes nothing. */
        start() {
            loop ??= run()
        },
        async stop() {
            stopped = true
            controller.abort()
            await loop
        },
        get stopped() {
            return stopped
        },
    }
}

export type IncidentPublisher = ReturnType<typeof createIncidentPublisher>
