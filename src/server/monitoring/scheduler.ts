import { setTimeout as delay } from 'node:timers/promises'

import { classifyProbeOutcome, unknownOutcome } from '@/lib/monitoring/classify.ts'
import { PROBE_TIMEOUT_MAX_MS } from '@/lib/monitoring/config.ts'
import type { Outcome } from '@/lib/monitoring/types.ts'

import { PlatformApiError } from '../platform-client.ts'
import { createBackoff } from './backoff.ts'
import type { HostDirectory } from './directory.ts'
import type { PlatformPorts } from './platform.ts'
import type { CheckStore, Claim } from './types.ts'

export const schedulerLimits = {
    /** The platform accepts at most 32 probes in one batch. */
    batchSize: 32,
    /** Batches in flight at once: 1,000 hosts take a handful of rounds even if each probe times out. */
    concurrentBatches: 6,
    /** The listing is repeated at least this often, to see added, changed and removed hosts. */
    relistIntervalMs: 300_000,
    /** A requested listing waits at least this long after the last one. */
    relistGapMs: 5_000,
    /** The longest the loop sleeps, so listings, sweeps and pauses are noticed. */
    idleWaitMs: 5_000,
    minWaitMs: 250,
    sweepIntervalMs: 60_000,
    /** A check the platform could not place is planned again after this. */
    removedHostDelayMs: 5_000,
    changedHostDelayMs: 1_000,
    deniedDelayMs: 60_000,
} as const

export interface SchedulerDeps {
    store: CheckStore
    directory: Pick<HostDirectory, 'refresh'>
    ports: Pick<PlatformPorts, 'probe'>
    /** One bounded retention sweep. */
    sweep?: () => Promise<unknown>
    now?: () => number
    random?: () => number
    sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>
    log?: (event: string, detail?: Record<string, unknown>) => void
    /** A newer generation replaced this process: all work has stopped. */
    onStale?: () => void
}

type Release = (claim: Claim, delayMs: number) => void

/**
 * The single scheduler of this process. It lists the hosts, leases due checks, probes them in
 * batches within the platform's limits, records the results and pauses with jitter when the
 * platform is busy, limits the budget or is unavailable. It stops all work once a newer
 * generation replaced this process, and when stopped it gives every lease back.
 */
export function createScheduler(deps: SchedulerDeps) {
    const now = deps.now ?? Date.now
    const log = deps.log ?? (() => undefined)
    const sleep =
        deps.sleep ??
        ((milliseconds: number, signal: AbortSignal) =>
            delay(milliseconds, undefined, { signal }).catch(() => undefined))
    const backoff = createBackoff(deps.random)
    const random = deps.random ?? Math.random
    const controller = new AbortController()
    const { signal } = controller
    let stopped = false
    let loop: Promise<void> | undefined
    let pausedUntil = 0
    let listWanted = true
    let lastListed = Number.NEGATIVE_INFINITY
    let listAfter = 0
    let listFailures = 0
    let lastSweep = Number.NEGATIVE_INFINITY
    let wakeUp: (() => void) | undefined

    function pause(milliseconds: number) {
        pausedUntil = Math.max(pausedUntil, now() + milliseconds)
    }

    /** True when the error ends all work: a newer generation, or this process stops. */
    function isFatal(error: unknown) {
        if (error instanceof PlatformApiError && error.staleGeneration) {
            if (!stopped) {
                stopped = true
                controller.abort()
                log('generation.stale')
                deps.onStale?.()
            }
            return true
        }
        return signal.aborted
    }

    async function relist() {
        const at = now()
        if (!(listWanted || at - lastListed >= schedulerLimits.relistIntervalMs)) return
        if (at < listAfter) return
        try {
            await deps.directory.refresh(signal)
            lastListed = at
            listWanted = false
            listFailures = 0
            listAfter = at + schedulerLimits.relistGapMs
        } catch (error) {
            if (isFatal(error)) return
            listFailures += 1
            listAfter =
                at +
                Math.round(Math.min(60_000, 5_000 * 2 ** listFailures) * (0.5 + 0.5 * random()))
            log('hosts.list.failed', { reason: describe(error) })
        }
    }

    async function sweep() {
        if (!deps.sweep || now() - lastSweep < schedulerLimits.sweepIntervalMs) return
        lastSweep = now()
        try {
            await deps.sweep()
        } catch (error) {
            log('retention.failed', { reason: describe(error) })
        }
    }

    async function record(claim: Claim, outcome: Outcome, revision: string, release: Release) {
        try {
            await deps.store.complete(claim, outcome, revision)
        } catch (error) {
            log('result.failed', { reason: describe(error) })
            release(claim, 0)
            pause(backoff.fail('unavailable'))
        }
    }

    async function runBatch(claims: Claim[]) {
        const releases = new Map<number, Claim[]>()
        const release: Release = (claim, delayMs) => {
            const group = releases.get(delayMs) ?? []
            group.push(claim)
            releases.set(delayMs, group)
        }
        try {
            let results
            try {
                results = await deps.ports.probe(
                    claims.map(({ hostId, domain, timeoutMs }) => ({
                        hostId,
                        domain,
                        timeoutMs: Math.min(timeoutMs, PROBE_TIMEOUT_MAX_MS),
                    })),
                    signal,
                )
            } catch (error) {
                if (isFatal(error)) {
                    for (const claim of claims) release(claim, 0)
                    return
                }
                const limited = error instanceof PlatformApiError && error.problem.status === 429
                const denied = error instanceof PlatformApiError && error.problem.status === 403
                const pauseMs = backoff.fail(limited ? 'rateLimited' : 'unavailable')
                pause(pauseMs)
                if (denied) listWanted = true
                for (const claim of claims) release(claim, pauseMs)
                log('probe.failed', { reason: describe(error), pauseMs })
                return
            }
            let probed = false
            for (const [index, claim] of claims.entries()) {
                const result = results[index]
                if (signal.aborted || !result) {
                    release(claim, 0)
                    continue
                }
                if (result.hostId !== claim.hostId || result.domain !== claim.domain) {
                    // An answer for another probe than the one sent is not an observation of this host.
                    await record(
                        claim,
                        unknownOutcome('invalid_response'),
                        claim.probeRevision,
                        release,
                    )
                    continue
                }
                switch (result.outcome) {
                    case 'probed': {
                        if (result.probeRevision !== claim.probeRevision) {
                            // Something the probe observes changed since the host was listed.
                            listWanted = true
                            release(claim, schedulerLimits.changedHostDelayMs)
                            break
                        }
                        probed = true
                        const outcome = classifyProbeOutcome(result, claim.expectedStatus)
                        if (outcome) await record(claim, outcome, result.probeRevision, release)
                        break
                    }
                    case 'busy':
                    case 'unavailable': {
                        const outcome = classifyProbeOutcome(result, claim.expectedStatus)
                        if (outcome) await record(claim, outcome, claim.probeRevision, release)
                        pause(backoff.fail(result.outcome))
                        break
                    }
                    case 'rateLimited':
                        pause(backoff.fail('rateLimited'))
                        release(claim, pausedUntil - now())
                        break
                    case 'configurationChanged':
                        listWanted = true
                        release(claim, schedulerLimits.changedHostDelayMs)
                        break
                    case 'scopeDenied':
                        listWanted = true
                        release(claim, schedulerLimits.deniedDelayMs)
                        break
                    case 'hostRemoved':
                    case 'hostDisabled':
                    case 'domainNotFound':
                        listWanted = true
                        release(claim, schedulerLimits.removedHostDelayMs)
                        break
                }
            }
            if (probed) backoff.succeed()
        } finally {
            for (const [delayMs, group] of releases) {
                await deps.store
                    .release(group, Math.max(0, delayMs))
                    .catch((error: unknown) => log('release.failed', { reason: describe(error) }))
            }
        }
    }

    /** One pass: list hosts when due, sweep, then probe what is due unless a pause is on. */
    async function tick() {
        if (stopped) return
        await relist()
        if (stopped) return
        await sweep()
        if (stopped || now() < pausedUntil) return
        const claims = await deps.store.claimDue(
            schedulerLimits.batchSize * schedulerLimits.concurrentBatches,
        )
        if (claims.length === 0) return
        const batches: Claim[][] = []
        for (let index = 0; index < claims.length; index += schedulerLimits.batchSize) {
            batches.push(claims.slice(index, index + schedulerLimits.batchSize))
        }
        const settled = await Promise.allSettled(batches.map(runBatch))
        for (const result of settled) {
            if (result.status === 'rejected' && !isFatal(result.reason)) {
                log('batch.failed', { reason: describe(result.reason) })
            }
        }
    }

    async function wait() {
        const at = now()
        let milliseconds: number = schedulerLimits.idleWaitMs
        if (at < pausedUntil) {
            milliseconds = Math.min(milliseconds, pausedUntil - at)
        } else {
            try {
                const due = await deps.store.nextDueAt()
                if (due !== null) milliseconds = Math.min(milliseconds, due - at)
            } catch {
                // Storage is unavailable: look again after the idle wait.
            }
        }
        const sleeping = new AbortController()
        wakeUp = () => sleeping.abort()
        await sleep(
            Math.max(schedulerLimits.minWaitMs, milliseconds),
            AbortSignal.any([signal, sleeping.signal]),
        )
        wakeUp = undefined
    }

    async function run() {
        while (!stopped) {
            try {
                await tick()
            } catch (error) {
                if (isFatal(error)) break
                log('tick.failed', { reason: describe(error) })
                pause(backoff.fail('unavailable'))
            }
            if (stopped) break
            await wait()
        }
    }

    return {
        tick,
        /** End the wait between two passes, for example after a policy was saved. */
        wake() {
            wakeUp?.()
        },
        /** Ask for a listing at the next pass, for example after the grant changed. */
        requestRelist() {
            listWanted = true
        },
        start() {
            loop ??= run()
        },
        /** Stop all work, wait for the running pass and give every lease back. */
        async stop() {
            stopped = true
            controller.abort()
            await loop
        },
        /** For tests and diagnostics: whether probing is paused, and until when. */
        get pausedUntil() {
            return pausedUntil
        },
        get stopped() {
            return stopped
        },
    }
}

export type Scheduler = ReturnType<typeof createScheduler>

function describe(error: unknown) {
    if (error instanceof PlatformApiError) {
        return `${error.problem.status} ${error.problem.code}`
    }
    return error instanceof Error ? error.name : 'unknown'
}
