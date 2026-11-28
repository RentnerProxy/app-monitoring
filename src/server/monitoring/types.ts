import type { Availability, MonitoringState, Outcome, OutcomeCode } from '@/lib/monitoring/types.ts'
import type { MonitoringSettings } from '@/lib/monitoring/settings.ts'

/** A proxy host of the last listing, as far as monitoring needs it. */
export interface ListedHost {
    hostId: string
    hostname: string
    enabled: boolean
    /** Every domain of the host, ascending. Empty when the platform listed none. */
    domains: string[]
    revision: string
    probeRevision: string | null
}

/** A due check whose lease this process holds. */
export interface Claim {
    policyId: string
    /** Fences every write: a changed policy has a new version. */
    version: string
    leaseToken: string
    hostId: string
    domain: string
    expectedStatus: number
    timeoutMs: number
    /** The probe revision of the host in the listing the check was planned with. */
    probeRevision: string
}

/** The storage the scheduler runs on. */
export interface CheckStore {
    /** Lease up to `limit` due checks, oldest first. Nothing is due while the engine is frozen. */
    claimDue(limit: number): Promise<Claim[]>
    /**
     * Record one result and advance the state in one transaction. False when the lease or the
     * policy version is no longer current, the host is no longer probeable or the engine is frozen:
     * nothing was recorded.
     */
    complete(claim: Claim, outcome: Outcome, observedRevision: string): Promise<boolean>
    /** Give leases back without a result. The checks are due again after `delayMs`. */
    release(claims: readonly Claim[], delayMs?: number): Promise<void>
    /** When the next check is due or its lease expires, as epoch milliseconds. */
    nextDueAt(): Promise<number | null>
}

/** The proxy host cache that listings fill. */
export interface HostStore {
    /** Insert or update hosts of one listing page, stamped with the start of the pass. */
    upsertHosts(hosts: readonly ListedHost[], stamp: Date): Promise<void>
    /** After a complete pass: remember which hosts no listing contained. */
    markMissing(stamp: Date): Promise<void>
    readHost(hostId: string): Promise<ListedHost | null>
}

export interface PolicyRow {
    id: string
    hostId: string
    version: string
    settings: MonitoringSettings
    state: MonitoringState
    lastCheckedAt: Date | null
    lastOutcome: MonitoringState | null
    lastCode: OutcomeCode | null
    lastDurationMs: number | null
    lastHttpStatus: number | null
    nextCheckAt: Date
}

/** A policy with the availability it has right now. */
export interface PolicyView extends PolicyRow {
    availability: Availability
}
