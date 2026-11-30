import type { SQL } from 'bun'

import { MONITORING_LIMITS } from '@/lib/monitoring/config.ts'
import { sameSettings, type MonitoringSettings } from '@/lib/monitoring/settings.ts'
import type { MonitoringState, OutcomeCode } from '@/lib/monitoring/types.ts'

import { prunePolicyHistory } from './retention.ts'
import { frozenKey, lockEngineShared } from './state.ts'
import type { PolicyRow } from './types.ts'

/** A monitored policy with the host as far as the availability needs it. */
export interface MonitoredRow {
    policy: PolicyRow
    host: { enabled: boolean; domains: string[] } | null
}

export interface OverviewEntry {
    hostId: string
    hostname: string
    hostEnabled: boolean
    policy: PolicyRow | null
    domains: string[]
}

export interface HistoryQuery {
    hostId: string
    status: 'all' | MonitoringState
    since?: string
    before?: { checkedAt: string; id: string }
    limit: number
}

export interface HistorySample {
    id: string
    checkedAt: string
    status: MonitoringState
    code: OutcomeCode
    durationMs: number | null
    httpStatus: number | null
}

export interface HistoryOutage {
    id: string
    startedAt: string
    detectedAt: string
    recoveryStartedAt: string | null
    recoveredAt: string | null
    failureCode: string
    recoveryCode: string | null
    closedReason: string | null
    closedAt: string | null
}

export interface History {
    samples: HistorySample[]
    outages: HistoryOutage[]
    nextCursor: { checkedAt: string; id: string } | null
}

export type SaveResult =
    { kind: 'saved' | 'unchanged'; policy: PolicyRow } | { kind: 'conflict' | 'limit' | 'frozen' }

/** The policy and history reads and the policy write the operations and the provider use. */
export interface PolicyStore {
    readPolicy(hostId: string): Promise<PolicyRow | null>
    savePolicy(input: {
        hostId: string
        expectedVersion: string | null
        settings: MonitoringSettings
    }): Promise<SaveResult>
    /** One page of known hosts by ID, after the host ID `cursor`. */
    readOverview(
        limit: number,
        cursor: string | undefined,
    ): Promise<{ entries: OverviewEntry[]; nextCursor: string | null }>
    /** The known hosts among these IDs with their policies, by host ID. */
    readHosts(hostIds: readonly string[]): Promise<OverviewEntry[]>
    /** Every monitored policy by host ID, at most `limit`. */
    readMonitored(limit: number): Promise<MonitoredRow[]>
    readHistory(query: HistoryQuery): Promise<History | null>
}

/** A UTC timestamp read as `(column AT TIME ZONE 'UTC')::text`, with its full microseconds. */
export function isoMicroseconds(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const [date = '', time = ''] = value.split(' ')
    const [clock = '', fraction = ''] = time.split('.')
    return `${date}T${clock}.${fraction.padEnd(6, '0')}Z`
}

function optionalDate(value: unknown) {
    return value instanceof Date ? value : null
}

export function toPolicy(row: Record<string, unknown>): PolicyRow {
    return {
        id: String(row.id),
        hostId: String(row.proxy_host_id),
        version: String(row.version),
        settings: {
            domain: String(row.domain),
            enabled: row.enabled === true,
            intervalSeconds: Number(row.interval_seconds),
            timeoutMs: Number(row.timeout_ms),
            expectedStatus: Number(row.expected_status),
            failureThreshold: Number(row.failure_threshold),
            recoveryThreshold: Number(row.recovery_threshold),
            retentionDays: Number(row.retention_days),
            sampleLimit: Number(row.sample_limit),
            incidentLimit: Number(row.incident_limit),
        },
        state: row.state as MonitoringState,
        lastCheckedAt: optionalDate(row.last_checked_at),
        lastOutcome: (row.last_outcome as MonitoringState | null) ?? null,
        lastCode: (row.last_code as OutcomeCode | null) ?? null,
        lastDurationMs: row.last_duration_ms === null ? null : Number(row.last_duration_ms),
        lastHttpStatus: row.last_http_status === null ? null : Number(row.last_http_status),
        nextCheckAt: row.next_check_at as Date,
    }
}

/** The policy tables behind the operations and the provider. */
/** A host row joined with its policy, as the overview and the host table cells read it. */
function overviewEntry(row: Record<string, unknown>): OverviewEntry {
    return {
        hostId: String(row.host_id),
        hostname: String(row.hostname),
        hostEnabled: row.host_enabled === true,
        domains: Array.isArray(row.domains) ? row.domains.map(String) : [],
        policy: row.id === null ? null : toPolicy({ ...row, proxy_host_id: row.host_id }),
    }
}

export function createPolicyStore(sql: SQL): PolicyStore {
    return {
        async readPolicy(hostId) {
            const [row] = await sql`
                SELECT p.* FROM app.host_check_policies p
                WHERE p.proxy_host_id = ${hostId}`
            return row ? toPolicy(row) : null
        },

        async savePolicy({ hostId, expectedVersion, settings }) {
            return sql.begin(async (transaction): Promise<SaveResult> => {
                await lockEngineShared(transaction)
                const [frozen] = await transaction`
                    SELECT 1 AS frozen FROM app.app_state WHERE key = ${frozenKey}`
                if (frozen) return { kind: 'frozen' }
                const [row] = await transaction`
                    SELECT p.* FROM app.host_check_policies p
                    WHERE p.proxy_host_id = ${hostId} FOR UPDATE`
                const existing = row ? toPolicy(row) : null
                // Saving what is already saved changes nothing, so a repeated request is safe.
                if (existing && sameSettings(existing.settings, settings)) {
                    return { kind: 'unchanged', policy: existing }
                }
                if ((existing?.version ?? null) !== expectedVersion) return { kind: 'conflict' }
                if (!existing) {
                    const [count] = await transaction`
                        SELECT count(*)::int AS total FROM app.host_check_policies`
                    if (Number(count?.total ?? 0) >= MONITORING_LIMITS.maxPolicies) {
                        return { kind: 'limit' }
                    }
                } else {
                    await transaction`
                        UPDATE app.host_check_incidents
                        SET closed_reason = ${settings.enabled ? 'policy_changed' : 'monitoring_disabled'},
                            closed_at = clock_timestamp(), recovery_started_at = NULL
                        WHERE policy_id = ${existing.id}::uuid AND closed_reason IS NULL`
                }
                const saved = existing
                    ? await transaction`
                        UPDATE app.host_check_policies p
                        SET domain = ${settings.domain}, enabled = ${settings.enabled},
                            interval_seconds = ${settings.intervalSeconds},
                            timeout_ms = ${settings.timeoutMs},
                            expected_status = ${settings.expectedStatus},
                            failure_threshold = ${settings.failureThreshold},
                            recovery_threshold = ${settings.recoveryThreshold},
                            retention_days = ${settings.retentionDays},
                            sample_limit = ${settings.sampleLimit},
                            incident_limit = ${settings.incidentLimit},
                            version = uuidv7(), probe_revision = NULL, state = 'unknown',
                            failure_count = 0, recovery_count = 0, failure_started_at = NULL,
                            recovery_started_at = NULL, last_checked_at = NULL, last_outcome = NULL,
                            last_code = NULL, last_duration_ms = NULL, last_http_status = NULL,
                            lease_token = NULL, lease_expires_at = NULL,
                            next_check_at = clock_timestamp(), updated_at = clock_timestamp()
                        WHERE p.id = ${existing.id}::uuid
                        RETURNING p.*`
                    : await transaction`
                        INSERT INTO app.host_check_policies AS p (
                            proxy_host_id, domain, enabled, interval_seconds, timeout_ms,
                            expected_status, failure_threshold, recovery_threshold,
                            retention_days, sample_limit, incident_limit
                        ) VALUES (
                            ${hostId}, ${settings.domain}, ${settings.enabled},
                            ${settings.intervalSeconds}, ${settings.timeoutMs},
                            ${settings.expectedStatus}, ${settings.failureThreshold},
                            ${settings.recoveryThreshold}, ${settings.retentionDays},
                            ${settings.sampleLimit}, ${settings.incidentLimit}
                        )
                        ON CONFLICT (proxy_host_id) DO NOTHING
                        RETURNING p.*`
                const [inserted] = saved
                if (!inserted) return { kind: 'conflict' }
                const policy = toPolicy(inserted)
                await prunePolicyHistory(transaction, {
                    id: policy.id,
                    retentionDays: settings.retentionDays,
                    sampleLimit: settings.sampleLimit,
                    incidentLimit: settings.incidentLimit,
                })
                return { kind: 'saved', policy }
            })
        },

        async readOverview(limit, cursor) {
            const rows = await sql`
                SELECT h.host_id, h.hostname, h.enabled AS host_enabled, h.domains, p.*
                FROM app.proxy_hosts h
                LEFT JOIN app.host_check_policies p ON p.proxy_host_id = h.host_id
                WHERE h.missing_since IS NULL
                    AND (${cursor ?? null}::text IS NULL OR h.host_id > ${cursor ?? null}::text)
                ORDER BY h.host_id
                LIMIT ${limit + 1}`
            const page = rows.slice(0, limit) as Record<string, unknown>[]
            return {
                entries: page.map(overviewEntry),
                nextCursor: rows.length > limit ? String(page.at(-1)?.host_id) : null,
            }
        },

        async readHosts(hostIds) {
            if (hostIds.length === 0) return []
            const rows = await sql`
                SELECT h.host_id, h.hostname, h.enabled AS host_enabled, h.domains, p.*
                FROM app.proxy_hosts h
                LEFT JOIN app.host_check_policies p ON p.proxy_host_id = h.host_id
                WHERE h.missing_since IS NULL AND h.host_id IN ${sql([...hostIds])}
                ORDER BY h.host_id`
            return (rows as Record<string, unknown>[]).map(overviewEntry)
        },

        async readMonitored(limit) {
            const rows = await sql`
                SELECT p.*, h.enabled AS host_enabled, h.domains
                FROM app.host_check_policies p
                LEFT JOIN app.proxy_hosts h
                    ON h.host_id = p.proxy_host_id AND h.missing_since IS NULL
                WHERE p.enabled
                ORDER BY p.proxy_host_id
                LIMIT ${limit}`
            return (rows as Record<string, unknown>[]).map((row) => ({
                policy: toPolicy(row),
                host:
                    row.host_enabled === null || row.host_enabled === undefined
                        ? null
                        : {
                              enabled: row.host_enabled === true,
                              domains: Array.isArray(row.domains) ? row.domains.map(String) : [],
                          },
            }))
        },

        async readHistory(query) {
            const [policy] = await sql`
                SELECT id FROM app.host_check_policies WHERE proxy_host_id = ${query.hostId}`
            if (!policy) return null
            const id = String(policy.id)
            const limit = Math.max(1, Math.min(MONITORING_LIMITS.historyLimit, query.limit))
            const samples = await sql`
                SELECT id, (checked_at AT TIME ZONE 'UTC')::text AS checked_at, status, code,
                    duration_ms, http_status
                FROM app.host_check_observations
                WHERE policy_id = ${id}::uuid
                    ${query.status === 'all' ? sql`` : sql`AND status = ${query.status}`}
                    ${query.since ? sql`AND checked_at >= ${query.since}::timestamptz` : sql``}
                    ${
                        query.before
                            ? sql`AND (checked_at, id) < (${query.before.checkedAt}::timestamptz, ${query.before.id}::uuid)`
                            : sql``
                    }
                ORDER BY checked_at DESC, id DESC
                LIMIT ${limit + 1}`
            const outages = await sql`
                SELECT id, (started_at AT TIME ZONE 'UTC')::text AS started_at,
                    (detected_at AT TIME ZONE 'UTC')::text AS detected_at,
                    (recovery_started_at AT TIME ZONE 'UTC')::text AS recovery_started_at,
                    (recovered_at AT TIME ZONE 'UTC')::text AS recovered_at,
                    failure_code, recovery_code, closed_reason,
                    (closed_at AT TIME ZONE 'UTC')::text AS closed_at
                FROM app.host_check_incidents
                WHERE policy_id = ${id}::uuid
                    ${
                        query.since
                            ? sql`AND (closed_at IS NULL OR closed_at >= ${query.since}::timestamptz)`
                            : sql``
                    }
                ORDER BY (closed_at IS NULL) DESC, started_at DESC, id DESC
                LIMIT ${limit}`
            const page = samples.slice(0, limit) as Record<string, unknown>[]
            const last = page.at(-1)
            return {
                samples: page.map((row) => ({
                    id: String(row.id),
                    checkedAt: isoMicroseconds(row.checked_at) ?? '',
                    status: row.status as MonitoringState,
                    code: row.code as OutcomeCode,
                    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
                    httpStatus: row.http_status === null ? null : Number(row.http_status),
                })),
                outages: (outages as Record<string, unknown>[]).map((row) => ({
                    id: String(row.id),
                    startedAt: isoMicroseconds(row.started_at) ?? '',
                    detectedAt: isoMicroseconds(row.detected_at) ?? '',
                    recoveryStartedAt: isoMicroseconds(row.recovery_started_at),
                    recoveredAt: isoMicroseconds(row.recovered_at),
                    failureCode: String(row.failure_code),
                    recoveryCode: row.recovery_code ? String(row.recovery_code) : null,
                    closedReason: row.closed_reason ? String(row.closed_reason) : null,
                    closedAt: isoMicroseconds(row.closed_at),
                })),
                nextCursor:
                    samples.length > limit && last
                        ? { checkedAt: isoMicroseconds(last.checked_at) ?? '', id: String(last.id) }
                        : null,
            }
        },
    }
}
