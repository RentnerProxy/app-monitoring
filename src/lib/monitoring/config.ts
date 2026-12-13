import type { MonitoringSettings } from './settings.ts'

/**
 * Monitoring settings of built-in host monitoring. The app keeps the same defaults and bounds so
 * that the legacy handoff imports a host policy without changing its meaning.
 */
export const MONITORING_DEFAULTS: Readonly<Omit<MonitoringSettings, 'domain'>> = {
    enabled: false,
    intervalSeconds: 60,
    timeoutMs: 3_000,
    expectedStatus: 200,
    failureThreshold: 3,
    recoveryThreshold: 2,
    retentionDays: 7,
    sampleLimit: 1_440,
    incidentLimit: 100,
}

export type MonitoringSettingName = Exclude<keyof typeof MONITORING_DEFAULTS, 'enabled'>

/** Inclusive bounds of each numeric setting. The database checks the same values. */
export const MONITORING_BOUNDS: Record<MonitoringSettingName, readonly [number, number]> = {
    intervalSeconds: [30, 86_400],
    timeoutMs: [1_000, 10_000],
    expectedStatus: [100, 599],
    failureThreshold: [1, 20],
    recoveryThreshold: [1, 20],
    retentionDays: [1, 30],
    sampleLimit: [10, 10_000],
    incidentLimit: [1, 1_000],
}

/**
 * The upstream deadline of a probe is at most 8 s in the platform contract. The operations accept
 * no higher timeout; a policy imported with a higher one is probed with this limit.
 */
export const PROBE_TIMEOUT_MAX_MS = 8_000

/** Every code an observation records. The database checks the same list. */
export const OUTCOME_CODES = [
    'expected_status',
    'unexpected_status',
    'upstream_unreachable',
    'upstream_timeout',
    'upstream_dns_failed',
    'tls_failed',
    'configuration_stale',
    'configuration_changed',
    'host_not_active',
    'runtime_unavailable',
    'busy',
    'invalid_response',
    'probe_restricted',
] as const

export const MONITORING_LIMITS = {
    maxPolicies: 1_000,
    // Global ceilings, not a minimum history promise: policies share them fairly.
    maxObservations: 100_000,
    maxIncidents: 10_000,
    historyLimit: 100,
    retentionSweepMs: 60_000,
    retentionDeleteLimit: 4_096,
    retentionPolicyPageSize: 8,
    /** Policies of hosts that no listing contains for this long are removed with their history. */
    missingHostDays: 30,
} as const

/** The platform's freshness rule for a sample of a policy: two intervals, one timeout and 15 s. */
export function staleAfterMs(intervalSeconds: number, timeoutMs: number) {
    return intervalSeconds * 2_000 + timeoutMs + 15_000
}
