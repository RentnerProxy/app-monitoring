import { isRecord } from '@/lib/guards.ts'

import { OUTCOME_CODES } from './config.ts'
import type { MonitoringSettings } from './settings.ts'
import type {
    ClosedReason,
    HistoryCursor,
    HistoryView,
    HostPolicyView,
    OutageView,
    PolicyView,
    SampleView,
} from './Types/views.types.ts'
import type { Availability, MonitoringState, OutcomeCode } from './types.ts'

const availabilities: readonly string[] = [
    'healthy',
    'unhealthy',
    'unknown',
    'stale',
    'disabled',
    'host_disabled',
    'domain_removed',
    'not_checked',
] satisfies readonly Availability[]
const states: readonly string[] = ['unknown', 'healthy', 'unhealthy'] satisfies MonitoringState[]
const closedReasons: readonly string[] = [
    'recovered',
    'policy_changed',
    'monitoring_disabled',
] satisfies ClosedReason[]
const outcomeCodes: readonly string[] = OUTCOME_CODES

export function isAvailability(value: unknown): value is Availability {
    return typeof value === 'string' && availabilities.includes(value)
}

function isState(value: unknown): value is MonitoringState {
    return typeof value === 'string' && states.includes(value)
}

function isOutcomeCode(value: unknown): value is OutcomeCode {
    return typeof value === 'string' && outcomeCodes.includes(value)
}

function isClosedReason(value: unknown): value is ClosedReason {
    return typeof value === 'string' && closedReasons.includes(value)
}

function isInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value)
}

function nullableInteger(value: unknown): number | null | undefined {
    if (value === null) return null
    return isInteger(value) ? value : undefined
}

/** A UTC timestamp of the app. Anything else is not a time. */
function readTime(value: unknown): Date | undefined {
    if (typeof value !== 'string') return
    const time = new Date(value)
    return Number.isNaN(time.getTime()) ? undefined : time
}

function nullableTime(value: unknown): Date | null | undefined {
    return value === null ? null : readTime(value)
}

/** An answer of the app that does not match its contract. */
export class InvalidResponseError extends Error {
    constructor(operation: string) {
        super(`Unexpected ${operation} response`)
        this.name = 'InvalidResponseError'
    }
}

/** Every setting but the domain: the defaults of a new policy. */
function readDefaults(value: unknown): Omit<MonitoringSettings, 'domain'> | undefined {
    if (!isRecord(value)) return
    const {
        enabled,
        intervalSeconds,
        timeoutMs,
        expectedStatus,
        failureThreshold,
        recoveryThreshold,
        retentionDays,
        sampleLimit,
        incidentLimit,
    } = value
    if (
        typeof enabled !== 'boolean' ||
        !isInteger(intervalSeconds) ||
        !isInteger(timeoutMs) ||
        !isInteger(expectedStatus) ||
        !isInteger(failureThreshold) ||
        !isInteger(recoveryThreshold) ||
        !isInteger(retentionDays) ||
        !isInteger(sampleLimit) ||
        !isInteger(incidentLimit)
    )
        return
    return {
        enabled,
        intervalSeconds,
        timeoutMs,
        expectedStatus,
        failureThreshold,
        recoveryThreshold,
        retentionDays,
        sampleLimit,
        incidentLimit,
    }
}

function readSettings(value: unknown): MonitoringSettings | undefined {
    const settings = readDefaults(value)
    if (!settings || !isRecord(value) || typeof value.domain !== 'string') return
    return { domain: value.domain, ...settings }
}

/** Read every entry, or nothing when one entry does not match. */
function readEach<T>(values: readonly unknown[], read: (value: unknown) => T | undefined) {
    const entries: T[] = []
    for (const value of values) {
        const entry = read(value)
        if (entry === undefined) return
        entries.push(entry)
    }
    return entries
}

function readPolicy(value: unknown): PolicyView | null | undefined {
    if (value === null) return null
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.version !== 'string')
        return
    const settings = readSettings(value.settings)
    const lastCheckedAt = nullableTime(value.lastCheckedAt)
    const nextCheckAt = nullableTime(value.nextCheckAt)
    const lastDurationMs = nullableInteger(value.lastDurationMs)
    const lastHttpStatus = nullableInteger(value.lastHttpStatus)
    const { state, availability, lastOutcome, lastCode } = value
    if (
        !settings ||
        !isState(state) ||
        !isAvailability(availability) ||
        lastCheckedAt === undefined ||
        nextCheckAt === undefined ||
        lastDurationMs === undefined ||
        lastHttpStatus === undefined ||
        !(lastOutcome === null || isState(lastOutcome)) ||
        !(lastCode === null || isOutcomeCode(lastCode))
    )
        return
    return {
        id: value.id,
        version: value.version,
        settings,
        state,
        availability,
        lastCheckedAt,
        lastOutcome,
        lastCode,
        lastDurationMs,
        lastHttpStatus,
        nextCheckAt,
    }
}

/** Read the result of `get-host-policy` or `save-host-policy`. */
export function readHostPolicy(value: unknown): HostPolicyView {
    if (
        !isRecord(value) ||
        typeof value.hostId !== 'string' ||
        typeof value.hostname !== 'string' ||
        !Array.isArray(value.domains)
    )
        throw new InvalidResponseError('host policy')
    const policy = readPolicy(value.policy)
    const defaults = readDefaults(value.defaults)
    const domains = readEach(value.domains, (domain) =>
        typeof domain === 'string' ? domain : undefined,
    )
    if (policy === undefined || !defaults || !domains) throw new InvalidResponseError('host policy')
    return { hostId: value.hostId, hostname: value.hostname, domains, policy, defaults }
}

function readSample(value: unknown): SampleView | undefined {
    if (!isRecord(value) || typeof value.id !== 'string') return
    const checkedAt = readTime(value.checkedAt)
    const durationMs = nullableInteger(value.durationMs)
    const httpStatus = nullableInteger(value.httpStatus)
    if (
        !checkedAt ||
        !isState(value.status) ||
        !isOutcomeCode(value.code) ||
        durationMs === undefined ||
        httpStatus === undefined
    )
        return
    return {
        id: value.id,
        checkedAt,
        status: value.status,
        code: value.code,
        durationMs,
        httpStatus,
    }
}

function readOutage(value: unknown): OutageView | undefined {
    if (!isRecord(value) || typeof value.id !== 'string') return
    const startedAt = readTime(value.startedAt)
    const detectedAt = readTime(value.detectedAt)
    const recoveryStartedAt = nullableTime(value.recoveryStartedAt)
    const recoveredAt = nullableTime(value.recoveredAt)
    const closedAt = nullableTime(value.closedAt)
    const { failureCode, recoveryCode, closedReason } = value
    if (
        !startedAt ||
        !detectedAt ||
        recoveryStartedAt === undefined ||
        recoveredAt === undefined ||
        closedAt === undefined ||
        !isOutcomeCode(failureCode) ||
        !(recoveryCode === null || isOutcomeCode(recoveryCode)) ||
        !(closedReason === null || isClosedReason(closedReason))
    )
        return
    return {
        id: value.id,
        startedAt,
        detectedAt,
        recoveryStartedAt,
        recoveredAt,
        failureCode,
        recoveryCode,
        closedReason,
        closedAt,
    }
}

function readCursor(value: unknown): HistoryCursor | null | undefined {
    if (value === null) return null
    if (!isRecord(value) || typeof value.checkedAt !== 'string' || typeof value.id !== 'string')
        return
    // The cursor goes back to the app unchanged, microseconds included.
    return { checkedAt: value.checkedAt, id: value.id }
}

/** Read the result of `get-host-history`. */
export function readHistory(value: unknown): HistoryView {
    if (!isRecord(value) || !Array.isArray(value.samples) || !Array.isArray(value.outages))
        throw new InvalidResponseError('history')
    const samples = readEach(value.samples, readSample)
    const outages = readEach(value.outages, readOutage)
    const nextCursor = readCursor(value.nextCursor)
    if (nextCursor === undefined || !samples || !outages) throw new InvalidResponseError('history')
    return { samples, outages, nextCursor }
}
