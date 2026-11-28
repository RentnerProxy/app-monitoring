import { availabilityOf } from '@/lib/monitoring/availability.ts'
import type { Availability } from '@/lib/monitoring/types.ts'

import type { PolicyRow } from './types.ts'

export interface HostFacts {
    enabled: boolean
    domains: readonly string[]
}

/** The availability of a policy right now, given what the host cache knows of its host. */
export function availabilityOfPolicy(
    policy: PolicyRow,
    host: HostFacts | null,
    now: Date,
): Availability {
    const { settings } = policy
    return availabilityOf(
        {
            enabled: settings.enabled,
            intervalSeconds: settings.intervalSeconds,
            timeoutMs: settings.timeoutMs,
            state: policy.state,
            lastCheckedAt: policy.lastCheckedAt,
            lastOutcome: policy.lastOutcome,
            host,
            domain: settings.domain,
        },
        now,
    )
}

const iso = (value: Date | null) => (value ? value.toISOString() : null)

/** Whether the scheduler would check this policy: it is on and its host and domain are active. */
export function isChecked(policy: PolicyRow, host: HostFacts | null) {
    return (
        policy.settings.enabled &&
        host !== null &&
        host.enabled &&
        host.domains.includes(policy.settings.domain)
    )
}

export function policyView(policy: PolicyRow, host: HostFacts, now: Date) {
    return {
        id: policy.id,
        version: policy.version,
        settings: policy.settings,
        state: policy.state,
        availability: availabilityOfPolicy(policy, host, now),
        lastCheckedAt: iso(policy.lastCheckedAt),
        lastOutcome: policy.lastOutcome,
        lastCode: policy.lastCode,
        lastDurationMs: policy.lastDurationMs,
        lastHttpStatus: policy.lastHttpStatus,
        nextCheckAt: isChecked(policy, host) ? iso(policy.nextCheckAt) : null,
    }
}
