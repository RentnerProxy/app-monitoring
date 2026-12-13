import { expect, test } from 'bun:test'

import { parseProtocolDocument } from '@rentnerproxy/app-contracts'
import fixtures from '@rentnerproxy/app-contracts/upstream-probe-fixtures.json'

import { classifyProbeOutcome, type ProbeOutcome } from '../lib/monitoring/classify.ts'
import type { Outcome } from '../lib/monitoring/types.ts'

// The SDK pairs each probe result with what built-in monitoring records for the same observation.
test.each(fixtures.cases.map((entry) => [entry.title, entry] as const))(
    'The classification matches built-in monitoring: %s',
    (_title, entry) => {
        const result = parseProtocolDocument('UpstreamProbeOutcome', entry.result)
        expect(classifyProbeOutcome(result, entry.expectedStatus)).toEqual(
            entry.monitoring as Outcome | null,
        )
    },
)

test('The fixtures cover every outcome the platform can report', () => {
    const outcomes = new Set(fixtures.cases.map((entry) => entry.result.outcome))
    for (const outcome of [
        'probed',
        'busy',
        'unavailable',
        'configurationChanged',
        'hostDisabled',
    ]) {
        expect(outcomes.has(outcome)).toBe(true)
    }
})

const probed = {
    outcome: 'probed',
    hostId: 'host-1',
    domain: 'app.example.net',
    probeRevision: 'a'.repeat(64),
    durationMs: 10,
    httpStatus: 200,
    failure: null,
} as const

function probe(overrides: Record<string, unknown>) {
    return parseProtocolDocument('UpstreamProbeOutcome', {
        ...probed,
        ...overrides,
    }) as ProbeOutcome
}

test('Only an explicit policy exclusion is recorded as a restricted probe', () => {
    const failure = { stage: 'upstream', code: 'skipped', reason: 'targetRestricted' }
    const result = probe({ httpStatus: null, durationMs: 8, failure })
    expect(result).toMatchObject({ failure })
    expect(classifyProbeOutcome(result, 200)).toEqual({
        status: 'unknown',
        code: 'probe_restricted',
        durationMs: null,
        httpStatus: null,
    })

    const skipped = { stage: 'upstream', code: 'skipped' }
    for (const mismatched of [
        probe({ httpStatus: null, failure: skipped }),
        probe({ httpStatus: null, failure: { ...skipped, reason: 'unknown' } }),
        probe({ httpStatus: 307, failure }),
    ]) {
        expect(classifyProbeOutcome(mismatched, 200)?.code).toBe('invalid_response')
    }

    expect(
        classifyProbeOutcome(
            probe({
                httpStatus: null,
                durationMs: 0,
                failure: { ...failure, code: 'upstream_unreachable' },
            }),
            200,
        ),
    ).toEqual({
        status: 'unhealthy',
        code: 'upstream_unreachable',
        durationMs: 0,
        httpStatus: null,
    })
})

test('Outcomes without a check record no observation', () => {
    for (const outcome of [
        'scopeDenied',
        'hostRemoved',
        'hostDisabled',
        'domainNotFound',
        'configurationChanged',
        'rateLimited',
    ]) {
        const result = parseProtocolDocument('UpstreamProbeOutcome', {
            outcome,
            hostId: 'host-1',
            domain: 'app.example.net',
        })
        expect(classifyProbeOutcome(result, 200)).toBeNull()
    }
})

test('Only the default expected status accepts every 2xx and 3xx status', () => {
    expect(classifyProbeOutcome(probe({ httpStatus: 399 }), 200)?.status).toBe('healthy')
    expect(classifyProbeOutcome(probe({ httpStatus: 400 }), 200)?.status).toBe('unhealthy')
    expect(classifyProbeOutcome(probe({ httpStatus: 199 }), 200)?.status).toBe('unhealthy')
    expect(classifyProbeOutcome(probe({ httpStatus: 301 }), 301)?.status).toBe('healthy')
    expect(classifyProbeOutcome(probe({ httpStatus: 302 }), 301)?.status).toBe('unhealthy')
    expect(classifyProbeOutcome(probe({ httpStatus: 204 }), 204)?.code).toBe('expected_status')
})

test('A result the app cannot classify is an invalid response, not a verdict', () => {
    const invalid: Outcome = {
        status: 'unknown',
        code: 'invalid_response',
        durationMs: null,
        httpStatus: null,
    }
    // No status and no failure, or a failure that is neither a verdict nor a configuration problem.
    expect(classifyProbeOutcome(probe({ httpStatus: null, failure: null }), 200)).toEqual(invalid)
    for (const code of ['upstream_responded', 'access_denied', 'upstream_error', 'redirect_host']) {
        const result = probe({ httpStatus: null, failure: { stage: 'upstream', code } })
        expect(classifyProbeOutcome(result, 200)).toEqual(invalid)
    }
    // An expected status outside the HTTP range is never a verdict either.
    expect(classifyProbeOutcome(probe({}), 99)).toEqual(invalid)
    expect(classifyProbeOutcome(probe({}), 600)).toEqual(invalid)
    expect(classifyProbeOutcome(probe({}), 200.5)).toEqual(invalid)
})

test('A configuration failure outranks a TLS failure and a response', () => {
    const result = probe({
        httpStatus: 200,
        failure: { stage: 'configuration', code: 'configuration_changed' },
    })
    expect(classifyProbeOutcome(result, 200)).toEqual({
        status: 'unknown',
        code: 'configuration_changed',
        durationMs: null,
        httpStatus: null,
    })
})
