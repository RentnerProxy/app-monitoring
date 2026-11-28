import { expect, test } from 'bun:test'

import { createFixtureOperations } from '../../../../scripts/dev/fixtures.ts'
import {
    InvalidResponseError,
    readHistory,
    readHostPolicy,
} from '../../../lib/monitoring/responses.ts'

const operations = createFixtureOperations()

test('A host policy reads with its times as dates', () => {
    const view = readHostPolicy(operations.call('get-host-policy', { hostId: 'host-app' }))
    expect(view.hostname).toBe('app.example.net')
    expect(view.domains).toContain('*.example.net')
    expect(view.policy?.lastCheckedAt).toBeInstanceOf(Date)
    expect(view.policy?.settings.domain).toBe('app.example.net')
    expect(view.defaults.timeoutMs).toBe(3_000)
    expect(
        readHostPolicy(operations.call('get-host-policy', { hostId: 'host-off' })).policy,
    ).toBeNull()
})

test('A history reads its checks, outages and the cursor unchanged', () => {
    const raw = operations.call('get-host-history', { hostId: 'host-app', limit: 100 }) as {
        nextCursor: { checkedAt: string; id: string }
    }
    const history = readHistory(raw)
    expect(history.samples).toHaveLength(100)
    expect(history.samples[0]?.checkedAt).toBeInstanceOf(Date)
    expect(history.outages[0]?.closedReason).toBe('recovered')
    // Microseconds go back to the app as they came.
    expect(history.nextCursor).toEqual(raw.nextCursor)
    expect(history.nextCursor?.checkedAt).toMatch(/\.\d{6}Z$/u)
})

test('An answer that breaks the contract is refused', () => {
    const policy = operations.call('get-host-policy', { hostId: 'host-app' }) as Record<string, any>
    for (const value of [
        null,
        { ...policy, domains: 'app.example.net' },
        { ...policy, defaults: { ...policy.defaults, timeoutMs: '3000' } },
        { ...policy, policy: { ...policy.policy, availability: 'great' } },
        { ...policy, policy: { ...policy.policy, lastCheckedAt: 'yesterday' } },
    ]) {
        expect(() => readHostPolicy(value)).toThrow(InvalidResponseError)
    }
    const history = operations.call('get-host-history', { hostId: 'host-app' }) as Record<
        string,
        any
    >
    for (const value of [
        { ...history, samples: [{ ...history.samples[0], status: 'stale' }] },
        { ...history, outages: [{ ...history.outages[0], closedReason: 'forgotten' }] },
        { ...history, nextCursor: 'abc' },
    ]) {
        expect(() => readHistory(value)).toThrow(InvalidResponseError)
    }
})
