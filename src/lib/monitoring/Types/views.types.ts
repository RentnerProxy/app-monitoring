import type { MonitoringSettings } from '../settings.ts'
import type { Availability, MonitoringState, OutcomeCode } from '../types.ts'

/** One host of `get-overview`, as the navigation page shows it. */
export interface OverviewHost {
    readonly hostId: string
    readonly hostname: string
    readonly monitored: boolean
    readonly availability: Availability
    readonly lastCheckedAt: string | null
    readonly lastDurationMs: number | null
    readonly lastHttpStatus: number | null
}

export interface OverviewSummary {
    readonly hosts: number
    readonly monitored: number
    readonly healthy: number
    readonly unhealthy: number
    readonly unknown: number
    readonly stale: number
}

export interface OverviewPage {
    readonly hosts: OverviewHost[]
    readonly nextCursor: string | null
}

/** The stored policy of a host with its current state (`PolicyView`). */
export interface PolicyView {
    readonly id: string
    readonly version: string
    readonly settings: MonitoringSettings
    readonly state: MonitoringState
    readonly availability: Availability
    readonly lastCheckedAt: Date | null
    readonly lastOutcome: MonitoringState | null
    readonly lastCode: OutcomeCode | null
    readonly lastDurationMs: number | null
    readonly lastHttpStatus: number | null
    readonly nextCheckAt: Date | null
}

/** The answer of `get-host-policy` and `save-host-policy` (`HostPolicy`). */
export interface HostPolicyView {
    readonly hostId: string
    readonly hostname: string
    readonly domains: readonly string[]
    readonly policy: PolicyView | null
    readonly defaults: Omit<MonitoringSettings, 'domain'>
}

/** One check of `get-host-history`. */
export interface SampleView {
    readonly id: string
    readonly checkedAt: Date
    readonly status: MonitoringState
    readonly code: OutcomeCode
    readonly durationMs: number | null
    readonly httpStatus: number | null
}

export type ClosedReason = 'recovered' | 'policy_changed' | 'monitoring_disabled'

/** One outage of `get-host-history`. */
export interface OutageView {
    readonly id: string
    readonly startedAt: Date
    readonly detectedAt: Date
    readonly recoveryStartedAt: Date | null
    readonly recoveredAt: Date | null
    readonly failureCode: OutcomeCode
    readonly recoveryCode: OutcomeCode | null
    readonly closedReason: ClosedReason | null
    readonly closedAt: Date | null
}

export interface HistoryCursor {
    readonly checkedAt: string
    readonly id: string
}

export interface HistoryView {
    readonly samples: SampleView[]
    readonly outages: OutageView[]
    readonly nextCursor: HistoryCursor | null
}

export type HistoryStatus = 'all' | MonitoringState
export type HistoryPeriod = 'recent' | 'hour' | 'day' | 'week'

export interface CheckSlot<T> {
    readonly id: string
    readonly sample: T | null
}
