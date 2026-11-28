import { expect, test } from 'bun:test'

import { availabilityOf } from '../lib/monitoring/availability.ts'
import { MONITORING_DEFAULTS, staleAfterMs } from '../lib/monitoring/config.ts'
import { advanceState, initialState } from '../lib/monitoring/state.ts'
import type { MonitoringState, Outcome, StateSnapshot } from '../lib/monitoring/types.ts'

const settings = {
    failureThreshold: MONITORING_DEFAULTS.failureThreshold,
    recoveryThreshold: MONITORING_DEFAULTS.recoveryThreshold,
}
const outcomes: Record<MonitoringState, Outcome> = {
    healthy: { status: 'healthy', code: 'expected_status', durationMs: 5, httpStatus: 200 },
    unhealthy: {
        status: 'unhealthy',
        code: 'upstream_timeout',
        durationMs: 3000,
        httpStatus: null,
    },
    unknown: { status: 'unknown', code: 'busy', durationMs: null, httpStatus: null },
}
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second))

/** Feed outcomes one second apart and return the state after each, plus every transition. */
function run(sequence: MonitoringState[], thresholds = settings) {
    let state: StateSnapshot = initialState
    const states: string[] = []
    const transitions: string[] = []
    for (const [index, status] of sequence.entries()) {
        const change = advanceState(state, outcomes[status], thresholds, at(index))
        state = change.snapshot
        states.push(state.state)
        if (change.transition) transitions.push(`${change.transition.kind}@${index}`)
    }
    return { states, transitions, state }
}

test('The availability is unknown before the first result', () => {
    expect(initialState).toEqual({
        state: 'unknown',
        failureCount: 0,
        recoveryCount: 0,
        failureStartedAt: null,
        recoveryStartedAt: null,
    })
    // Two failures are not enough: the host is still unknown, not healthy and not unhealthy.
    expect(run(['unhealthy', 'unhealthy']).states).toEqual(['unknown', 'unknown'])
})

test('A first healthy result makes an unknown host healthy at once', () => {
    expect(run(['healthy']).states).toEqual(['healthy'])
})

test('The failure threshold turns a host unhealthy and opens one outage', () => {
    const { states, transitions } = run([
        'healthy',
        'unhealthy',
        'unhealthy',
        'unhealthy',
        'unhealthy',
    ])
    expect(states).toEqual(['healthy', 'healthy', 'healthy', 'unhealthy', 'unhealthy'])
    expect(transitions).toEqual(['outage@3'])
})

test('The outage starts at the first failure of the streak', () => {
    let state: StateSnapshot = initialState
    let transition
    for (let index = 0; index < 3; index += 1) {
        const change = advanceState(state, outcomes.unhealthy, settings, at(10 + index))
        state = change.snapshot
        transition = change.transition
    }
    expect(transition).toEqual({
        kind: 'outage',
        firstObservedAt: at(10),
        confirmedAt: at(12),
        code: 'upstream_timeout',
    })
})

test('The recovery threshold ends the outage, and a failure interrupts the recovery', () => {
    const { states, transitions } = run([
        'unhealthy',
        'unhealthy',
        'unhealthy', // outage
        'healthy', // first success: still unhealthy
        'unhealthy', // interrupts the recovery streak
        'healthy', // starts over
        'healthy', // second success in a row: recovered
    ])
    expect(states).toEqual([
        'unknown',
        'unknown',
        'unhealthy',
        'unhealthy',
        'unhealthy',
        'unhealthy',
        'healthy',
    ])
    expect(transitions).toEqual(['outage@2', 'recovery@6'])
})

test('A recovery threshold of three needs three successes in a row', () => {
    const thresholds = { failureThreshold: 1, recoveryThreshold: 3 }
    expect(run(['unhealthy', 'healthy', 'healthy', 'healthy'], thresholds).states).toEqual([
        'unhealthy',
        'unhealthy',
        'unhealthy',
        'healthy',
    ])
})

test('An unknown result keeps the state and clears every streak', () => {
    const { states, transitions } = run([
        'unhealthy',
        'unhealthy',
        'unknown',
        'unhealthy',
        'unhealthy',
    ])
    // The streak restarts after the unknown result: four failures, but never three in a row.
    expect(states).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
    expect(transitions).toEqual([])
    const unhealthy = run(['unhealthy', 'unhealthy', 'unhealthy', 'healthy', 'unknown', 'healthy'])
    expect(unhealthy.states.at(-1)).toBe('unhealthy')
    expect(unhealthy.transitions).toEqual(['outage@2'])
})

test('The thresholds hold for every pair, against an independent model', () => {
    // Model: the state changes when the last N results in a row all say so.
    function model(sequence: MonitoringState[], failure: number, recovery: number) {
        let state: MonitoringState = 'unknown'
        let streak = 0
        let previous: MonitoringState | undefined
        for (const status of sequence) {
            streak = status === previous ? streak + 1 : 1
            previous = status
            if (status === 'healthy') {
                if (state !== 'unhealthy' || streak >= recovery) state = 'healthy'
            } else if (status === 'unhealthy' && state !== 'unhealthy' && streak >= failure) {
                state = 'unhealthy'
            }
        }
        return state
    }
    let seed = 12345
    const random = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648
        return seed / 2147483648
    }
    const kinds: MonitoringState[] = ['healthy', 'unhealthy', 'unknown']
    for (let round = 0; round < 400; round += 1) {
        const failure = 1 + Math.floor(random() * 5)
        const recovery = 1 + Math.floor(random() * 5)
        const sequence = Array.from(
            { length: 12 },
            () => kinds[Math.floor(random() * 3)] ?? 'unknown',
        )
        const { state } = run(sequence, { failureThreshold: failure, recoveryThreshold: recovery })
        expect(state.state).toBe(model(sequence, failure, recovery))
    }
})

const monitored = {
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 3_000,
    state: 'healthy' as const,
    lastCheckedAt: at(0),
    lastOutcome: 'healthy' as const,
    host: { enabled: true, domains: ['app.example.net'] },
    domain: 'app.example.net',
}

test('A check is fresh until two intervals, one timeout and 15 seconds have passed', () => {
    const limit = staleAfterMs(60, 3_000)
    expect(limit).toBe(138_000)
    const start = monitored.lastCheckedAt
    expect(availabilityOf(monitored, new Date(start.getTime() + limit))).toBe('healthy')
    expect(availabilityOf(monitored, new Date(start.getTime() + limit + 1))).toBe('stale')
    // The rule follows the policy's own interval and timeout.
    const slow = { ...monitored, intervalSeconds: 300, timeoutMs: 8_000 }
    expect(availabilityOf(slow, new Date(start.getTime() + 600_000 + 8_000 + 15_000))).toBe(
        'healthy',
    )
})

test('The availability says why a host is not checked', () => {
    const now = at(1)
    expect(availabilityOf({ ...monitored, enabled: false }, now)).toBe('disabled')
    expect(availabilityOf({ ...monitored, host: null }, now)).toBe('host_disabled')
    const off = { enabled: false, domains: ['app.example.net'] }
    expect(availabilityOf({ ...monitored, host: off }, now)).toBe('host_disabled')
    const moved = { enabled: true, domains: ['other.example.net'] }
    expect(availabilityOf({ ...monitored, host: moved }, now)).toBe('domain_removed')
    const fresh = {
        ...monitored,
        lastCheckedAt: null,
        lastOutcome: null,
        state: 'unknown' as const,
    }
    expect(availabilityOf(fresh, now)).toBe('not_checked')
    expect(availabilityOf({ ...monitored, lastOutcome: 'unknown' }, now)).toBe('unknown')
    const down = { ...monitored, state: 'unhealthy' as const, lastOutcome: 'unhealthy' as const }
    expect(availabilityOf(down, now)).toBe('unhealthy')
    // A failure below the threshold leaves an unknown host unknown.
    const below = { ...monitored, state: 'unknown' as const, lastOutcome: 'unhealthy' as const }
    expect(availabilityOf(below, now)).toBe('unknown')
})
