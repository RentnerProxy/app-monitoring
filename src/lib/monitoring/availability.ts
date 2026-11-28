import { staleAfterMs } from './config.ts'
import type { Availability, MonitoringState } from './types.ts'

/** What the availability of a policy depends on. */
export interface AvailabilityInput {
    enabled: boolean
    intervalSeconds: number
    timeoutMs: number
    state: MonitoringState
    lastCheckedAt: Date | null
    lastOutcome: MonitoringState | null
    /** Null while the host is unknown to the app. */
    host: { enabled: boolean; domains: readonly string[] } | null
    domain: string
}

/**
 * The availability of a monitored host as built-in monitoring presents it: why a host is not
 * checked, whether the last check is too old, and otherwise the confirmed state. A last check
 * that could not be classified shows as unknown, whatever the state before it was.
 */
export function availabilityOf(input: AvailabilityInput, now: Date): Availability {
    if (!input.enabled) return 'disabled'
    if (input.host === null || !input.host.enabled) return 'host_disabled'
    if (!input.host.domains.includes(input.domain)) return 'domain_removed'
    if (input.lastCheckedAt === null) return 'not_checked'
    if (
        now.getTime() - input.lastCheckedAt.getTime() >
        staleAfterMs(input.intervalSeconds, input.timeoutMs)
    ) {
        return 'stale'
    }
    return input.lastOutcome === 'unknown' ? 'unknown' : input.state
}

export type SampleState = 'healthy' | 'unhealthy' | 'unknown' | 'stale'

export interface SampleInput extends AvailabilityInput {
    hostId: string
    lastHttpStatus: number | null
    lastDurationMs: number | null
}

/** One sample of the monitoring provider, as the SDK contract defines it. */
export interface MonitoringSampleDocument {
    serviceId: string
    proxyHostId: string
    observedAt: string
    healthy: boolean
    state: SampleState
    latencyMs: number | null
}

/**
 * The sample of one monitored host. The state follows the availability: stale when the last
 * check is older than the platform's freshness rule, unknown while no check is classified, and
 * healthy or unhealthy otherwise. `healthy` is true exactly for the healthy state. The latency
 * is the duration of the last check that got a response, else null.
 */
export function toSample(input: SampleInput, now: Date): MonitoringSampleDocument {
    const availability = availabilityOf(input, now)
    const state: SampleState =
        availability === 'healthy' || availability === 'unhealthy' || availability === 'stale'
            ? availability
            : 'unknown'
    const answered = state === 'healthy' || state === 'unhealthy'
    return {
        serviceId: input.hostId,
        proxyHostId: input.hostId,
        // Without a check the sample says "unknown as of now".
        observedAt: (input.lastCheckedAt ?? now).toISOString(),
        healthy: state === 'healthy',
        state,
        latencyMs:
            answered && input.lastHttpStatus !== null && input.lastDurationMs !== null
                ? input.lastDurationMs
                : null,
    }
}
