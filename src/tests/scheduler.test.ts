import { expect, test } from 'bun:test'

import { parseProtocolDocument } from '@rentnerproxy/app-contracts'

import type { ProbeOutcome } from '../lib/monitoring/classify.ts'
import type { Outcome } from '../lib/monitoring/types.ts'
import { PlatformApiError } from '../server/platform-client.ts'
import { createScheduler, schedulerLimits } from '../server/monitoring/scheduler.ts'
import type { CheckStore, Claim } from '../server/monitoring/types.ts'

const revision = 'a'.repeat(64)

function problem(status: number, code: string) {
    return new PlatformApiError(
        'probeUpstreams',
        parseProtocolDocument('Problem', {
            type: `urn:rentnerproxy:problem:${code}`,
            code,
            status,
            title: code,
            requestId: crypto.randomUUID(),
        }),
    )
}

function probed(claim: Claim, httpStatus: number | null = 200, extra: object = {}): ProbeOutcome {
    return parseProtocolDocument('UpstreamProbeOutcome', {
        outcome: 'probed',
        hostId: claim.hostId,
        domain: claim.domain,
        probeRevision: claim.probeRevision,
        durationMs: 12,
        httpStatus,
        failure: null,
        ...extra,
    })
}

function plain(claim: { hostId: string; domain: string }, outcome: string): ProbeOutcome {
    return parseProtocolDocument('UpstreamProbeOutcome', {
        outcome,
        hostId: claim.hostId,
        domain: claim.domain,
    })
}

interface Entry {
    claim: Omit<Claim, 'leaseToken'>
    dueAt: number
    token: string | null
}

/** An in-memory store with the lease and fence semantics of the SQL one. */
function createFakeStore(clock: { now: number }, count: number, overrides: Partial<Claim> = {}) {
    const entries = new Map<string, Entry>()
    for (let index = 0; index < count; index += 1) {
        const hostId = `host-${String(index).padStart(4, '0')}`
        entries.set(hostId, {
            claim: {
                policyId: `policy-${index}`,
                version: 'v1',
                hostId,
                domain: `${hostId}.example.net`,
                expectedStatus: 200,
                timeoutMs: 3_000,
                probeRevision: revision,
                ...overrides,
            },
            dueAt: clock.now,
            token: null,
        })
    }
    const recorded: { hostId: string; outcome: Outcome; revision: string }[] = []
    const released: { hostId: string; delayMs: number }[] = []
    let claimCalls = 0
    let tokens = 0
    const store: CheckStore = {
        async claimDue(limit) {
            claimCalls += 1
            const due = [...entries.values()]
                .filter((entry) => entry.token === null && entry.dueAt <= clock.now)
                .toSorted((left, right) => left.dueAt - right.dueAt)
                .slice(0, limit)
            return due.map((entry) => {
                tokens += 1
                entry.token = `token-${tokens}`
                return { ...entry.claim, leaseToken: entry.token }
            })
        },
        async complete(claim, outcome, observed) {
            const entry = entries.get(claim.hostId)
            if (!entry || entry.token !== claim.leaseToken) return false
            recorded.push({ hostId: claim.hostId, outcome, revision: observed })
            entry.token = null
            entry.dueAt = clock.now + 60_000
            return true
        },
        async release(claims, delayMs = 0) {
            for (const claim of claims) {
                const entry = entries.get(claim.hostId)
                if (!entry || entry.token !== claim.leaseToken) continue
                entry.token = null
                entry.dueAt = Math.max(entry.dueAt, clock.now + delayMs)
                released.push({ hostId: claim.hostId, delayMs })
            }
        },
        async nextDueAt() {
            const due = [...entries.values()].map((entry) => entry.dueAt)
            return due.length ? Math.min(...due) : null
        },
    }
    return {
        store,
        entries,
        recorded,
        released,
        claimCalls: () => claimCalls,
    }
}

type ProbeFn = (
    targets: readonly { hostId: string; domain: string; timeoutMs: number }[],
    signal: AbortSignal,
) => Promise<ProbeOutcome[]>

function setup(options: {
    count: number
    probe?: (claims: Claim[]) => Array<ProbeOutcome | undefined>
    probeFn?: ProbeFn
    claim?: Partial<Claim>
    refresh?: () => Promise<void>
    sweep?: () => Promise<unknown>
    random?: () => number
    complete?: CheckStore['complete']
}) {
    const clock = { now: Date.UTC(2026, 0, 1) }
    const fake = createFakeStore(clock, options.count, options.claim)
    const probes: { hostId: string; domain: string; timeoutMs: number }[][] = []
    const refreshes: number[] = []
    const logs: string[] = []
    let stale = 0
    let inFlight = 0
    let maxInFlight = 0
    const byHost = new Map<string, Claim>()
    const scheduler = createScheduler({
        store: {
            ...fake.store,
            async claimDue(limit) {
                const claims = await fake.store.claimDue(limit)
                for (const claim of claims) byHost.set(claim.hostId, claim)
                return claims
            },
            complete: (claim, outcome, observed) =>
                (options.complete ?? fake.store.complete)(claim, outcome, observed),
        },
        directory: {
            async refresh() {
                refreshes.push(clock.now)
                await options.refresh?.()
            },
        },
        ports: {
            async probe(targets, signal) {
                probes.push([...targets])
                inFlight += 1
                maxInFlight = Math.max(maxInFlight, inFlight)
                try {
                    await Promise.resolve()
                    if (options.probeFn) return await options.probeFn(targets, signal)
                    const claims = targets.map((target) => byHost.get(target.hostId) as Claim)
                    const scripted = options.probe?.(claims) ?? []
                    return claims.map((claim, index) => scripted[index] ?? probed(claim))
                } finally {
                    inFlight -= 1
                }
            },
        },
        ...(options.sweep && { sweep: options.sweep }),
        now: () => clock.now,
        random: options.random ?? (() => 1),
        sleep: () => new Promise(() => undefined),
        log: (event) => logs.push(event),
        onStale: () => {
            stale += 1
        },
    })
    return {
        clock,
        fake,
        scheduler,
        probes,
        refreshes,
        logs,
        stale: () => stale,
        maxInFlight: () => maxInFlight,
    }
}

test('Due checks go out in batches of at most 32, each host once, within the probe deadline', async () => {
    const { scheduler, probes, fake } = setup({ count: 70, claim: { timeoutMs: 10_000 } })
    await scheduler.tick()
    expect(probes.map((batch) => batch.length).toSorted((a, b) => b - a)).toEqual([32, 32, 6])
    const hosts = probes.flat().map(({ hostId }) => hostId)
    expect(new Set(hosts).size).toBe(70)
    // The platform accepts at most 8 s; a policy with more is probed with the limit.
    expect(probes.flat().every(({ timeoutMs }) => timeoutMs === 8_000)).toBe(true)
    expect(probes.flat()[0]).toEqual({
        hostId: expect.any(String),
        domain: expect.stringMatching(/\.example\.net$/u),
        timeoutMs: 8_000,
    })
    expect(fake.recorded).toHaveLength(70)
})

test('At most six batches are in flight, and a large backlog takes several passes', async () => {
    const { scheduler, probes, maxInFlight, fake } = setup({ count: 300 })
    await scheduler.tick()
    expect(maxInFlight()).toBe(schedulerLimits.concurrentBatches)
    expect(probes).toHaveLength(6)
    expect(fake.recorded).toHaveLength(192)
    await scheduler.tick()
    expect(fake.recorded).toHaveLength(300)
    expect(probes.every((batch) => batch.length <= 32)).toBe(true)
})

test('A first pass lists the hosts, and the listing repeats every five minutes', async () => {
    const { scheduler, refreshes, clock } = setup({ count: 1 })
    await scheduler.tick()
    expect(refreshes).toHaveLength(1)
    clock.now += 299_000
    await scheduler.tick()
    expect(refreshes).toHaveLength(1)
    clock.now += 1_000
    await scheduler.tick()
    expect(refreshes).toHaveLength(2)
})

test('A busy platform is an unknown result, and probing pauses with growing jitter', async () => {
    const { scheduler, clock, fake } = setup({
        count: 1,
        probe: (claims) => [plain(claims[0] as Claim, 'busy')],
    })
    await scheduler.tick()
    expect(fake.recorded).toHaveLength(1)
    expect(fake.recorded[0]?.outcome).toEqual({
        status: 'unknown',
        code: 'busy',
        durationMs: null,
        httpStatus: null,
    })
    // random() = 1: the pause is the full first step of one second.
    expect(scheduler.pausedUntil).toBe(clock.now + 1_000)
    const claimsBefore = fake.claimCalls()
    await scheduler.tick()
    expect(fake.claimCalls()).toBe(claimsBefore)
    // The second step doubles; a success starts over.
    clock.now += 1_000
    fake.entries.get('host-0000')!.dueAt = clock.now
    await scheduler.tick()
    expect(scheduler.pausedUntil).toBe(clock.now + 2_000)
})

test('The pause doubles with each failure, stops at a minute and is drawn from the upper half', async () => {
    const delays: number[] = []
    const harness = setup({
        count: 1,
        random: () => 0,
        probe: (claims) => [plain(claims[0] as Claim, 'unavailable')],
    })
    for (let attempt = 0; attempt < 8; attempt += 1) {
        harness.fake.entries.get('host-0000')!.dueAt = harness.clock.now
        harness.clock.now = Math.max(harness.clock.now, harness.scheduler.pausedUntil)
        const before = harness.clock.now
        await harness.scheduler.tick()
        delays.push(harness.scheduler.pausedUntil - before)
    }
    // Base 5 s; random() = 0 draws half of each ceiling: 5, 10, 20, 40, 60, 60 s.
    expect(delays).toEqual([2_500, 5_000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000])
})

test('A budget the platform exhausted records nothing and holds the check back', async () => {
    const { scheduler, fake, clock } = setup({
        count: 2,
        probe: (claims) => [plain(claims[0] as Claim, 'rateLimited'), undefined],
    })
    await scheduler.tick()
    // Only the host the platform did not place is released; the other one was probed.
    expect(fake.recorded.map(({ hostId }) => hostId)).toEqual(['host-0001'])
    expect(fake.released).toEqual([{ hostId: 'host-0000', delayMs: 10_000 }])
    expect(scheduler.pausedUntil).toBe(clock.now + 10_000)
    expect(fake.entries.get('host-0000')?.dueAt).toBe(clock.now + 10_000)
})

test('An unavailable runtime is an unknown observation and pauses probing', async () => {
    const { scheduler, fake, clock } = setup({
        count: 1,
        probe: (claims) => [plain(claims[0] as Claim, 'unavailable')],
    })
    await scheduler.tick()
    expect(fake.recorded[0]?.outcome).toMatchObject({
        status: 'unknown',
        code: 'runtime_unavailable',
    })
    expect(scheduler.pausedUntil).toBe(clock.now + 5_000)
})

test('A failed batch gives its leases back and pauses; throttling pauses longer', async () => {
    for (const [error, pause] of [
        [problem(503, 'platformUnavailable'), 5_000],
        [problem(429, 'rateLimited'), 10_000],
        [new TypeError('socket closed'), 5_000],
    ] as const) {
        const { scheduler, fake, clock } = setup({
            count: 3,
            probeFn: async () => {
                throw error
            },
        })
        await scheduler.tick()
        expect(fake.recorded).toEqual([])
        expect(fake.released).toHaveLength(3)
        expect(fake.released.every(({ delayMs }) => delayMs === pause)).toBe(true)
        expect(scheduler.pausedUntil).toBe(clock.now + pause)
        expect(scheduler.stopped).toBe(false)
    }
})

test('A newer generation stops all work and gives the leases back', async () => {
    const { scheduler, fake, stale, probes } = setup({
        count: 5,
        probeFn: async () => {
            throw problem(412, 'staleGeneration')
        },
    })
    await scheduler.tick()
    expect(stale()).toBe(1)
    expect(scheduler.stopped).toBe(true)
    expect(fake.recorded).toEqual([])
    expect(fake.released).toHaveLength(5)
    // Nothing more is claimed or probed, however often the scheduler is asked.
    const claims = fake.claimCalls()
    await scheduler.tick()
    await scheduler.tick()
    expect(fake.claimCalls()).toBe(claims)
    expect(probes).toHaveLength(1)
    expect(stale()).toBe(1)
})

test('A rejected credential or generation while listing stops all work too', async () => {
    for (const error of [
        problem(401, 'appCredentialRejected'),
        problem(403, 'installationContextRejected'),
    ]) {
        const { scheduler, fake, stale } = setup({
            count: 2,
            refresh: async () => {
                throw error
            },
        })
        await scheduler.tick()
        expect(stale()).toBe(1)
        expect(fake.claimCalls()).toBe(0)
    }
})

test('A failed listing is retried later and does not stop probing of known hosts', async () => {
    let failures = 1
    const { scheduler, refreshes, fake, clock, logs } = setup({
        count: 1,
        refresh: async () => {
            if (failures-- > 0) throw problem(503, 'platformUnavailable')
        },
    })
    await scheduler.tick()
    expect(logs).toContain('hosts.list.failed')
    expect(fake.recorded).toHaveLength(1)
    clock.now += 1_000
    await scheduler.tick()
    expect(refreshes).toHaveLength(1)
    clock.now += 60_000
    await scheduler.tick()
    expect(refreshes).toHaveLength(2)
})

test('A removed, disabled or unknown domain lists the hosts again without recording a result', async () => {
    for (const outcome of ['hostRemoved', 'hostDisabled', 'domainNotFound']) {
        const { scheduler, fake, refreshes, clock } = setup({
            count: 1,
            probe: (claims) => [plain(claims[0] as Claim, outcome)],
        })
        await scheduler.tick()
        expect(fake.recorded).toEqual([])
        expect(fake.released).toEqual([{ hostId: 'host-0000', delayMs: 5_000 }])
        expect(refreshes).toHaveLength(1)
        // The next listing is not hot-looped: it waits for the gap after the last one.
        clock.now += 1_000
        await scheduler.tick()
        expect(refreshes).toHaveLength(1)
        clock.now += schedulerLimits.relistGapMs
        await scheduler.tick()
        expect(refreshes).toHaveLength(2)
    }
})

test('A configuration change during the probe discards the result', async () => {
    const { scheduler, fake, refreshes, clock } = setup({
        count: 1,
        probe: (claims) => [plain(claims[0] as Claim, 'configurationChanged')],
    })
    await scheduler.tick()
    expect(fake.recorded).toEqual([])
    expect(fake.released).toEqual([{ hostId: 'host-0000', delayMs: 1_000 }])
    clock.now += schedulerLimits.relistGapMs
    await scheduler.tick()
    expect(refreshes).toHaveLength(2)
})

test('A result that observed another probe revision than the listing is discarded', async () => {
    const { scheduler, fake, refreshes, clock } = setup({
        count: 1,
        probe: (claims) => [probed(claims[0] as Claim, 200, { probeRevision: 'b'.repeat(64) })],
    })
    await scheduler.tick()
    expect(fake.recorded).toEqual([])
    expect(fake.released).toHaveLength(1)
    clock.now += schedulerLimits.relistGapMs
    await scheduler.tick()
    expect(refreshes).toHaveLength(2)
})

test('A grant that no longer covers the host holds the check back for a minute', async () => {
    const { scheduler, fake } = setup({
        count: 1,
        probe: (claims) => [plain(claims[0] as Claim, 'scopeDenied')],
    })
    await scheduler.tick()
    expect(fake.recorded).toEqual([])
    expect(fake.released).toEqual([{ hostId: 'host-0000', delayMs: 60_000 }])
})

test('An answer for another host or domain is an invalid response', async () => {
    const { scheduler, fake } = setup({
        count: 1,
        probe: (claims) => [probed({ ...(claims[0] as Claim), hostId: 'other' })],
    })
    await scheduler.tick()
    expect(fake.recorded[0]?.outcome).toMatchObject({ status: 'unknown', code: 'invalid_response' })
})

test('Results are classified with the expected status of each policy', async () => {
    const { scheduler, fake } = setup({
        count: 2,
        claim: { expectedStatus: 204 },
        probe: (claims) => [probed(claims[0] as Claim, 204), probed(claims[1] as Claim, 200)],
    })
    await scheduler.tick()
    expect(fake.recorded.map(({ outcome }) => outcome.status)).toEqual(['healthy', 'unhealthy'])
})

test('A storage failure while recording gives the lease back and pauses', async () => {
    const harness = setup({
        count: 1,
        complete: async () => {
            throw new Error('connection reset')
        },
    })
    await harness.scheduler.tick()
    expect(harness.fake.released).toEqual([{ hostId: 'host-0000', delayMs: 0 }])
    expect(harness.scheduler.pausedUntil).toBe(harness.clock.now + 5_000)
    expect(harness.logs).toContain('result.failed')
})

test('A restarted or overlapping process never records a check twice', async () => {
    const clock = { now: Date.UTC(2026, 0, 1) }
    const fake = createFakeStore(clock, 40)
    const make = () => {
        const claimed: Claim[] = []
        const scheduler = createScheduler({
            store: {
                ...fake.store,
                claimDue: async (limit) => {
                    const claims = await fake.store.claimDue(limit)
                    claimed.push(...claims)
                    return claims
                },
            },
            directory: { refresh: async () => undefined },
            ports: {
                probe: async (targets) =>
                    targets.map((target) =>
                        probed({
                            ...(claimed.find((claim) => claim.hostId === target.hostId) as Claim),
                        }),
                    ),
            },
            now: () => clock.now,
            sleep: () => new Promise(() => undefined),
        })
        return scheduler
    }
    await Promise.all([make().tick(), make().tick()])
    // Every policy was probed by exactly one of the two processes.
    expect(fake.recorded).toHaveLength(40)
    expect(new Set(fake.recorded.map(({ hostId }) => hostId)).size).toBe(40)
})

test('Stopping aborts a running probe, gives the leases back and records nothing', async () => {
    let started: () => void = () => undefined
    const probing = new Promise<void>((resolve) => {
        started = resolve
    })
    const clock = { now: Date.UTC(2026, 0, 1) }
    const fake = createFakeStore(clock, 3)
    const scheduler = createScheduler({
        store: fake.store,
        directory: { refresh: async () => undefined },
        ports: {
            probe: (_targets, signal) =>
                new Promise((_resolve, reject) => {
                    started()
                    signal.addEventListener('abort', () =>
                        reject(new DOMException('aborted', 'AbortError')),
                    )
                }),
        },
        now: () => clock.now,
        sleep: (_ms, signal) =>
            new Promise((resolve) => {
                if (signal.aborted) resolve()
                signal.addEventListener('abort', () => resolve())
            }),
    })
    scheduler.start()
    await probing
    await scheduler.stop()
    expect(fake.recorded).toEqual([])
    expect(fake.released).toHaveLength(3)
    expect(fake.entries.get('host-0000')?.token).toBeNull()
    expect(scheduler.stopped).toBe(true)
})

test('Retention sweeps run at most once a minute', async () => {
    let sweeps = 0
    const { scheduler, clock } = setup({
        count: 0,
        sweep: async () => {
            sweeps += 1
        },
    })
    await scheduler.tick()
    await scheduler.tick()
    expect(sweeps).toBe(1)
    clock.now += 60_000
    await scheduler.tick()
    expect(sweeps).toBe(2)
})

test('A failing sweep does not stop probing', async () => {
    const { scheduler, fake, logs } = setup({
        count: 1,
        sweep: async () => {
            throw new Error('lock timeout')
        },
    })
    await scheduler.tick()
    expect(logs).toContain('retention.failed')
    expect(fake.recorded).toHaveLength(1)
})

test('Nothing is probed while a pause is on, and probing resumes after it', async () => {
    const { scheduler, fake, clock } = setup({
        count: 1,
        probe: (claims) => [plain(claims[0] as Claim, 'busy')],
    })
    await scheduler.tick()
    expect(fake.recorded).toHaveLength(1)
    fake.entries.get('host-0000')!.dueAt = clock.now
    clock.now += 999
    await scheduler.tick()
    expect(fake.recorded).toHaveLength(1)
    clock.now += 1
    await scheduler.tick()
    expect(fake.recorded).toHaveLength(2)
})
