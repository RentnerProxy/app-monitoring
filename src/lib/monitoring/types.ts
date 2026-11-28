import type { OUTCOME_CODES } from './config.ts'

export type MonitoringState = 'unknown' | 'healthy' | 'unhealthy'
export type OutcomeCode = (typeof OUTCOME_CODES)[number]

/** What one check recorded. A check without a response has no duration or status. */
export interface Outcome {
    readonly status: MonitoringState
    readonly code: OutcomeCode
    readonly durationMs: number | null
    readonly httpStatus: number | null
}

/** The persistent state of a policy: the availability and the streak towards a transition. */
export interface StateSnapshot {
    readonly state: MonitoringState
    readonly failureCount: number
    readonly recoveryCount: number
    readonly failureStartedAt: Date | null
    readonly recoveryStartedAt: Date | null
}

export interface Transition {
    readonly kind: 'outage' | 'recovery'
    readonly firstObservedAt: Date
    readonly confirmedAt: Date
    readonly code: OutcomeCode
}

export interface StateChange {
    readonly snapshot: StateSnapshot
    readonly transition: Transition | null
}

/** The availability the overview shows, including why a host is not checked. */
export type Availability =
    MonitoringState | 'disabled' | 'host_disabled' | 'domain_removed' | 'not_checked' | 'stale'
