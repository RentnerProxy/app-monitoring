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
    /** How often the open state was asserted again after its first delivery. */
    reassertions: number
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

/**
 * One key per incident and state: a repeated delivery reuses it, a later state has its own. Each
 * assertion again of a lasting outage has a key of its own too: the platform replays the stored
 * answer of a key it already knows and would never recreate an incident it dropped while
 * notifications were paused, but a new key for an open state that exists changes nothing.
 */
export function idempotencyKey(incidentId: string, state: IncidentState, reassertion = 0) {
    return reassertion > 0 && state === 'open'
        ? `${incidentId}-open-r${reassertion}`
        : `${incidentId}-${state}`
}

export interface OutboxStore {
    /** Entries that owe the platform a state, oldest first, continued outages before others. */
    due(limit: number, reassertAfterMs: number): Promise<OutboxEntry[]>
    /**
     * The platform holds this state now. A resolved state is never taken back. `reassertion` is
     * the number of the assertion again that was accepted, if it was one.
     */
    delivered(incidentId: string, state: IncidentState, reassertion?: number): Promise<void>
    /**
     * Try again after the delay, with one more failed attempt on record, but only while the entry
     * still has the state the failed attempt saw: an end that became due meanwhile stays due.
     */
    postpone(
        entry: Pick<OutboxEntry, 'incidentId' | 'desired' | 'delivered'>,
        delayMs: number,
    ): Promise<void>
    /**
     * The platform will not take the open state. A conflict is final. A removed host is checked
     * again after the delay: the grant may cover it once more.
     */
    block(
        incidentId: string,
        reason: 'conflict' | 'host_unavailable',
        delayMs?: number,
    ): Promise<void>
    /** The host is listed again: send the open state after all. */
    unblock(incidentId: string): Promise<void>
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
                    blocked, attempts, reassertions
                FROM app.incident_outbox
                WHERE next_attempt_at <= clock_timestamp()
                    AND (delivered IS DISTINCT FROM desired
                        OR (desired = 'open' AND delivered = 'open' AND blocked IS NULL
                            AND asserted_at <= clock_timestamp()
                                - ${reassertAfterMs} * interval '1 millisecond'))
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
                reassertions: Number(row.reassertions),
            }))
        },

        async delivered(incidentId, state, reassertion = 0) {
            await sql`
                UPDATE app.incident_outbox
                SET delivered = ${state}, attempts = 0, asserted_at = clock_timestamp(),
                    reassertions = greatest(reassertions, ${reassertion}),
                    updated_at = clock_timestamp()
                WHERE incident_id = ${incidentId}::uuid AND delivered IS DISTINCT FROM 'resolved'`
        },

        async postpone({ incidentId, desired, delivered }, delayMs) {
            await sql`
                UPDATE app.incident_outbox
                SET attempts = attempts + 1, updated_at = clock_timestamp(),
                    next_attempt_at = clock_timestamp() + ${Math.round(delayMs)} * interval '1 millisecond'
                WHERE incident_id = ${incidentId}::uuid AND desired = ${desired}
                    AND delivered IS NOT DISTINCT FROM ${delivered}::text`
        },

        async block(incidentId, reason, delayMs = 0) {
            // A conflict means that the platform holds the key open for another host or category:
            // it counts as delivered, so that the end is still sent and closes that incident.
            await sql`
                UPDATE app.incident_outbox
                SET blocked = ${reason}, attempts = 0, updated_at = clock_timestamp(),
                    next_attempt_at = clock_timestamp()
                        + ${Math.round(delayMs)} * interval '1 millisecond',
                    delivered = CASE WHEN ${reason} = 'conflict' THEN 'open' ELSE delivered END
                WHERE incident_id = ${incidentId}::uuid AND delivered IS DISTINCT FROM 'resolved'`
        },

        async unblock(incidentId) {
            await sql`
                UPDATE app.incident_outbox
                SET blocked = NULL, attempts = 0, next_attempt_at = clock_timestamp(),
                    updated_at = clock_timestamp()
                WHERE incident_id = ${incidentId}::uuid AND blocked = 'host_unavailable'`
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
    /**
     * An open outage is asserted again this often, because the platform keeps none while it pauses
     * notifications. Each assertion again stores a record at the platform, whose limit is 10,000
     * messages for 30 days, so it is spaced out.
     */
    reassertMs: 3_600_000,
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
            if (entry.desired === 'resolved') {
                // Nothing was told and nothing can observe the host recover: nothing to end.
                await store.delivered(entry.incidentId, entry.desired)
                return true
            }
            // A host that is not listed may only be out of the grant for now: look again later,
            // and send the outage once the host is listed.
            if (await store.hostGone(entry.hostId)) {
                await store.block(entry.incidentId, 'host_unavailable', limits.hostPendingMs)
                return true
            }
            await store.unblock(entry.incidentId)
            entry = { ...entry, blocked: null }
        }
        // What the failed attempt saw: a state that changed meanwhile keeps its own deadline.
        let seen: Pick<OutboxEntry, 'incidentId' | 'desired' | 'delivered'> = entry
        for (const state of plan(entry)) {
            const change: IncidentChange =
                state === 'open' ? openChange(entry) : { status: 'resolved' }
            const reassertion =
                state === 'open' && entry.delivered === 'open' ? entry.reassertions + 1 : 0
            try {
                // oxlint-disable-next-line no-await-in-loop -- The states of one outage go in order.
                await ports.setIncident(
                    entry.incidentId,
                    idempotencyKey(entry.incidentId, state, reassertion),
                    change,
                    signal,
                )
                // oxlint-disable-next-line no-await-in-loop -- Recorded before the next state.
                await store.delivered(entry.incidentId, state, reassertion)
                seen = { ...seen, delivered: state }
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
                        await store.delivered(entry.incidentId, state, reassertion)
                        seen = { ...seen, delivered: state }
                        continue
                    }
                    if (status === 404 && state === 'open') {
                        // oxlint-disable-next-line no-await-in-loop -- The answer ends this entry.
                        if (await store.hostGone(entry.hostId)) {
                            log('incident.hostRemoved')
                            // oxlint-disable-next-line no-await-in-loop -- The block ends this entry.
                            await store.block(
                                entry.incidentId,
                                'host_unavailable',
                                limits.hostPendingMs,
                            )
                            return true
                        }
                        // oxlint-disable-next-line no-await-in-loop -- The answer ends this entry.
                        await store.postpone(seen, limits.hostPendingMs)
                        return true
                    }
                }
                const pauseMs = retryDelay(entry.attempts)
                log('incident.failed', { reason: describe(error), pauseMs })
                // oxlint-disable-next-line no-await-in-loop -- The failure ends this entry.
                await store.postpone(seen, pauseMs)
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
