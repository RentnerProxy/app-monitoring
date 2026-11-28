import { expect, test } from 'bun:test'

import { ContractError, parseProtocolDocument } from '@rentnerproxy/app-contracts'

import { MONITORING_DEFAULTS, staleAfterMs } from '../lib/monitoring/config.ts'
import type { MonitoringState, OutcomeCode } from '../lib/monitoring/types.ts'
import type { MonitoredRow, PolicyStore } from '../server/monitoring/policies.ts'
import { invokeMonitoringProvider, monitoringProvider } from '../server/monitoring/provider.ts'
import type { PolicyRow } from '../server/monitoring/types.ts'

const now = new Date('2026-06-01T12:00:00.000Z')
const ago = (milliseconds: number) => new Date(now.getTime() - milliseconds)

function monitored(hostId: string, overrides: Partial<PolicyRow> = {}): MonitoredRow {
    return {
        policy: {
            id: crypto.randomUUID(),
            hostId,
            version: crypto.randomUUID(),
            settings: {
                domain: `${hostId}.example.net`,
                ...MONITORING_DEFAULTS,
                enabled: true,
            },
            state: 'healthy',
            lastCheckedAt: ago(10_000),
            lastOutcome: 'healthy',
            lastCode: 'expected_status',
            lastDurationMs: 42,
            lastHttpStatus: 200,
            nextCheckAt: now,
            ...overrides,
        },
        host: { enabled: true, domains: [`${hostId}.example.net`] },
    }
}

function storeOf(rows: MonitoredRow[]) {
    const requested: number[] = []
    const store: Pick<PolicyStore, 'readMonitored'> = {
        readMonitored: async (limit) => {
            requested.push(limit)
            return rows.slice(0, limit)
        },
    }
    return { store, requested }
}

async function samplesOf(rows: MonitoredRow[], limit = 1_000) {
    const result = await invokeMonitoringProvider(
        storeOf(rows).store,
        { profile: 'monitoring', payload: { limit } },
        now,
    )
    expect(result.profile).toBe('monitoring')
    return (result.payload as { samples: Record<string, unknown>[] }).samples
}

test('A healthy host reports its latency and a healthy state', async () => {
    const [sample] = await samplesOf([monitored('host-1')])
    expect(sample).toEqual({
        serviceId: 'host-1',
        proxyHostId: 'host-1',
        observedAt: ago(10_000).toISOString(),
        healthy: true,
        state: 'healthy',
        latencyMs: 42,
    })
})

test('An unhealthy host keeps its response time, one without a response has none', async () => {
    const answered = monitored('host-1', {
        state: 'unhealthy',
        lastOutcome: 'unhealthy',
        lastCode: 'unexpected_status',
        lastHttpStatus: 503,
        lastDurationMs: 61,
    })
    const silent = monitored('host-2', {
        state: 'unhealthy',
        lastOutcome: 'unhealthy',
        lastCode: 'upstream_timeout',
        lastHttpStatus: null,
        lastDurationMs: 3_000,
    })
    const samples = await samplesOf([answered, silent])
    expect(samples.map(({ state, healthy, latencyMs }) => [state, healthy, latencyMs])).toEqual([
        ['unhealthy', false, 61],
        ['unhealthy', false, null],
    ])
})

test('A check older than the freshness rule makes the sample stale', async () => {
    const limit = staleAfterMs(60, 3_000)
    const fresh = monitored('host-1', { lastCheckedAt: ago(limit) })
    const old = monitored('host-2', { lastCheckedAt: ago(limit + 1) })
    const samples = await samplesOf([fresh, old])
    expect(samples.map(({ state, healthy, latencyMs }) => [state, healthy, latencyMs])).toEqual([
        ['healthy', true, 42],
        ['stale', false, null],
    ])
    // The sample still names when the last check ran, so the platform can show its age.
    expect(samples[1]?.observedAt).toBe(ago(limit + 1).toISOString())
})

test('The freshness rule follows the interval and the timeout of the policy', async () => {
    const settings = {
        ...monitored('host-1').policy.settings,
        intervalSeconds: 30,
        timeoutMs: 1_000,
    }
    const limit = staleAfterMs(30, 1_000)
    expect(limit).toBe(76_000)
    const [sample] = await samplesOf([
        monitored('host-1', { settings, lastCheckedAt: ago(limit + 1) }),
    ])
    expect(sample?.state).toBe('stale')
})

test('A host without a classified check is unknown, as of now', async () => {
    const unchecked = monitored('host-1', {
        state: 'unknown',
        lastCheckedAt: null,
        lastOutcome: null,
        lastCode: null,
        lastDurationMs: null,
        lastHttpStatus: null,
    })
    const unclassified = monitored('host-2', {
        state: 'healthy',
        lastOutcome: 'unknown',
        lastCode: 'configuration_changed',
        lastHttpStatus: null,
        lastDurationMs: null,
    })
    const samples = await samplesOf([unchecked, unclassified])
    expect(samples[0]).toMatchObject({
        state: 'unknown',
        healthy: false,
        latencyMs: null,
        observedAt: now.toISOString(),
    })
    // The host was healthy before, but its last check could not be classified.
    expect(samples[1]).toMatchObject({ state: 'unknown', healthy: false, latencyMs: null })
})

test('A host that is off or lost its domain is unknown', async () => {
    const off = {
        ...monitored('host-1'),
        host: { enabled: false, domains: ['host-1.example.net'] },
    }
    const moved = {
        ...monitored('host-2'),
        host: { enabled: true, domains: ['elsewhere.example.net'] },
    }
    const gone = { ...monitored('host-3'), host: null }
    const samples = await samplesOf([off, moved, gone])
    expect(samples.map(({ state, healthy }) => [state, healthy])).toEqual([
        ['unknown', false],
        ['unknown', false],
        ['unknown', false],
    ])
})

test('At most the requested number of samples is returned, and the store is asked for no more', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => monitored(`host-${index}`))
    const { store, requested } = storeOf(rows)
    const result = await invokeMonitoringProvider(
        store,
        { profile: 'monitoring', payload: { limit: 4 } },
        now,
    )
    expect((result.payload as { samples: unknown[] }).samples).toHaveLength(4)
    expect(requested).toEqual([4])
    expect(await samplesOf(rows, 1)).toHaveLength(1)
    expect(await samplesOf(rows, 1_000)).toHaveLength(6)
})

test('A store that returns more than asked for cannot make the provider exceed the limit', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => monitored(`host-${index}`))
    const result = await invokeMonitoringProvider(
        { readMonitored: async () => rows },
        { profile: 'monitoring', payload: { limit: 3 } },
        now,
    )
    expect((result.payload as { samples: unknown[] }).samples).toHaveLength(3)
})

test('Every state is valid for the SDK, and healthy matches the state', async () => {
    const states: [MonitoringState, OutcomeCode, Partial<PolicyRow>][] = [
        ['healthy', 'expected_status', {}],
        [
            'unhealthy',
            'tls_failed',
            { state: 'unhealthy', lastOutcome: 'unhealthy', lastHttpStatus: null },
        ],
        ['unknown', 'busy', { lastOutcome: 'unknown' }],
        ['unknown', 'busy', { lastCheckedAt: null, lastOutcome: null }],
        ['unknown', 'busy', { lastCheckedAt: ago(staleAfterMs(60, 3_000) + 1) }],
    ]
    const rows = states.map(([, code, overrides], index) =>
        monitored(`host-${index}`, { lastCode: code, ...overrides }),
    )
    const result = parseProtocolDocument('ProviderResult', {
        profile: 'monitoring',
        payload: { samples: await samplesOf(rows) },
    })
    const samples = (result.payload as { samples: { healthy: boolean; state: string }[] }).samples
    for (const sample of samples) expect(sample.healthy).toBe(sample.state === 'healthy')
    expect(samples.map(({ state }) => state)).toEqual([
        'healthy',
        'unhealthy',
        'unknown',
        'unknown',
        'stale',
    ])
})

test('The SDK rejects a sample whose healthy flag contradicts its state', () => {
    // What a naive provider returns: healthy for anything that is not unhealthy.
    for (const state of ['stale', 'unknown'] as const) {
        expect(() =>
            parseProtocolDocument('ProviderResult', {
                profile: 'monitoring',
                payload: {
                    samples: [
                        {
                            serviceId: 'host-1',
                            proxyHostId: 'host-1',
                            observedAt: now.toISOString(),
                            healthy: true,
                            state,
                            latencyMs: null,
                        },
                    ],
                },
            }),
        ).toThrow(ContractError)
    }
})

test('The request is the SDK request: a limit from 1 to 1,000 and the monitoring profile', async () => {
    const { store } = storeOf([])
    for (const payload of [
        { limit: 0 },
        { limit: 1_001 },
        { limit: 1.5 },
        {},
        { limit: 1, extra: 1 },
    ]) {
        await expect(
            invokeMonitoringProvider(store, { profile: 'monitoring', payload }, now),
        ).rejects.toThrow(ContractError)
    }
    await expect(
        invokeMonitoringProvider(
            store,
            { profile: 'dns', payload: { action: 'check', challengeId: 'c' } },
            now,
        ),
    ).rejects.toThrow()
    await expect(invokeMonitoringProvider(store, 'monitoring', now)).rejects.toThrow(ContractError)
})

test('The provider registration matches the SDK and the manifest', () => {
    expect(parseProtocolDocument('ProviderRegistration', monitoringProvider)).toEqual(
        monitoringProvider,
    )
})
