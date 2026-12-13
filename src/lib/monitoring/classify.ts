import type { ProtocolDocument } from '@rentnerproxy/app-contracts'

import { MONITORING_DEFAULTS } from './config.ts'
import type { Outcome, OutcomeCode } from './types.ts'

export type ProbeOutcome = ProtocolDocument<'UpstreamProbeOutcome'>

export function unknownOutcome(code: OutcomeCode): Outcome {
    return { status: 'unknown', code, durationMs: null, httpStatus: null }
}

/**
 * Classify the result of one probe using the reported failure and expected HTTP status. Returns
 * null when the host changed, is disabled or removed, the grant no longer covers it, or this
 * installation exhausted its probe budget. Busy, unavailable and restricted probes are unknown.
 */
export function classifyProbeOutcome(result: ProbeOutcome, expectedStatus: number): Outcome | null {
    switch (result.outcome) {
        case 'probed':
            break
        case 'busy':
            return unknownOutcome('busy')
        case 'unavailable':
            return unknownOutcome('runtime_unavailable')
        default:
            return null
    }
    if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
        return unknownOutcome('invalid_response')
    }
    const { failure, httpStatus, durationMs } = result
    if (failure?.stage === 'configuration') {
        return unknownOutcome(failure.code)
    }
    if (failure?.stage === 'tls') {
        return { status: 'unhealthy', code: 'tls_failed', durationMs, httpStatus: null }
    }
    if (failure === null) {
        if (httpStatus === null) return unknownOutcome('invalid_response')
        const accepted =
            httpStatus === expectedStatus ||
            (expectedStatus === MONITORING_DEFAULTS.expectedStatus &&
                httpStatus >= 200 &&
                httpStatus < 400)
        return {
            status: accepted ? 'healthy' : 'unhealthy',
            code: accepted ? 'expected_status' : 'unexpected_status',
            durationMs,
            httpStatus,
        }
    }
    if (
        failure.code === 'skipped' &&
        failure.reason === 'targetRestricted' &&
        httpStatus === null
    ) {
        return unknownOutcome('probe_restricted')
    }
    if (
        failure.code === 'upstream_unreachable' ||
        failure.code === 'upstream_timeout' ||
        failure.code === 'upstream_dns_failed'
    ) {
        return { status: 'unhealthy', code: failure.code, durationMs, httpStatus: null }
    }
    return unknownOutcome('invalid_response')
}
