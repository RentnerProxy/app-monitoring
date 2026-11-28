import type { SQL, TransactionSQL } from 'bun'

import { advanceState } from '@/lib/monitoring/state.ts'
import type { MonitoringState, Outcome } from '@/lib/monitoring/types.ts'

import { prunePolicyHistory } from './retention.ts'
import { frozenKey, lockEngineShared } from './state.ts'
import type { CheckStore, Claim } from './types.ts'

/** A lease outlives one probe batch (10 s deadline) with room for storage. */
export const leaseMs = 45_000

type Transaction = TransactionSQL

/**
 * Leased claims, fenced results and cadence over the policy table. Every writer of a result
 * repeats the lease token and policy version: a result of a process that lost its lease, of a
 * replaced policy or of an older generation records nothing, so a restart or an overlap of two
 * processes never counts a check twice.
 */
export function createCheckStore(sql: SQL): CheckStore {
    return {
        async claimDue(limit) {
            if (!Number.isInteger(limit) || limit < 1) return []
            const rows = await sql.begin(async (transaction) => {
                await lockEngineShared(transaction)
                return transaction`
                WITH due AS (
                    SELECT p.id
                    FROM app.host_check_policies p
                    JOIN app.proxy_hosts h ON h.host_id = p.proxy_host_id
                    WHERE p.enabled AND h.enabled AND h.missing_since IS NULL
                        AND h.probe_revision IS NOT NULL
                        AND h.domains @> to_jsonb(p.domain)
                        AND p.next_check_at <= clock_timestamp()
                        AND (p.lease_expires_at IS NULL OR p.lease_expires_at <= clock_timestamp())
                        AND NOT EXISTS (SELECT 1 FROM app.app_state s WHERE s.key = ${frozenKey})
                    ORDER BY p.next_check_at, p.id
                    LIMIT ${limit}
                    FOR UPDATE OF p SKIP LOCKED
                )
                UPDATE app.host_check_policies p
                SET lease_token = gen_random_uuid(),
                    lease_expires_at = clock_timestamp() + ${leaseMs} * interval '1 millisecond'
                FROM due, app.proxy_hosts h
                WHERE p.id = due.id AND h.host_id = p.proxy_host_id
                RETURNING p.id, p.version, p.lease_token, p.proxy_host_id, p.domain,
                    p.expected_status, p.timeout_ms, p.next_check_at,
                    h.probe_revision AS host_probe_revision`
            })
            return rows.map((row: Record<string, unknown>): Claim => ({
                policyId: String(row.id),
                version: String(row.version),
                leaseToken: String(row.lease_token),
                hostId: String(row.proxy_host_id),
                domain: String(row.domain),
                expectedStatus: Number(row.expected_status),
                timeoutMs: Number(row.timeout_ms),
                probeRevision: String(row.host_probe_revision),
            }))
        },

        async complete(claim, outcome, observedRevision) {
            return sql
                .begin((transaction) => record(transaction, claim, outcome, observedRevision))
                .catch((error: unknown) => {
                    if (error instanceof LeaseExpired) return false
                    throw error
                })
        },

        async release(claims, delayMs = 0) {
            if (claims.length === 0) return
            const delay = Math.max(0, Math.round(delayMs))
            await sql.begin(async (transaction) => {
                for (const claim of claims) {
                    await transaction`
                        UPDATE app.host_check_policies
                        SET lease_token = NULL, lease_expires_at = NULL,
                            next_check_at = greatest(
                                next_check_at,
                                clock_timestamp() + ${delay} * interval '1 millisecond'
                            )
                        WHERE id = ${claim.policyId}::uuid AND version = ${claim.version}::uuid
                            AND lease_token = ${claim.leaseToken}::uuid`
                }
            })
        },

        async nextDueAt() {
            const [row] = await sql`
                SELECT floor(extract(epoch FROM min(
                    greatest(p.next_check_at, coalesce(p.lease_expires_at, p.next_check_at))
                )) * 1000)::float8 AS due
                FROM app.host_check_policies p
                JOIN app.proxy_hosts h ON h.host_id = p.proxy_host_id
                WHERE p.enabled AND h.enabled AND h.missing_since IS NULL
                    AND h.probe_revision IS NOT NULL
                    AND h.domains @> to_jsonb(p.domain)
                    AND NOT EXISTS (SELECT 1 FROM app.app_state s WHERE s.key = ${frozenKey})`
            return typeof row?.due === 'number' ? row.due : null
        },
    }
}

interface LockedPolicy {
    id: string
    version: string
    domain: string
    state: MonitoringState
    failure_count: number
    recovery_count: number
    failure_started_at: Date | null
    recovery_started_at: Date | null
    failure_threshold: number
    recovery_threshold: number
    retention_days: number
    sample_limit: number
    incident_limit: number
    probe_revision: string | null
    now: Date
    host_enabled: boolean | null
    host_has_domain: boolean | null
}

async function record(
    transaction: Transaction,
    claim: Claim,
    outcome: Outcome,
    observedRevision: string,
): Promise<boolean> {
    await lockEngineShared(transaction)
    const [policy] = (await transaction`
        SELECT p.id, p.version, p.domain, p.state, p.failure_count, p.recovery_count,
            p.failure_started_at, p.recovery_started_at, p.failure_threshold,
            p.recovery_threshold, p.retention_days, p.sample_limit, p.incident_limit,
            p.probe_revision, clock_timestamp() AS now,
            h.enabled AS host_enabled, h.domains @> to_jsonb(p.domain) AS host_has_domain
        FROM app.host_check_policies p
        LEFT JOIN app.proxy_hosts h ON h.host_id = p.proxy_host_id AND h.missing_since IS NULL
        WHERE p.id = ${claim.policyId}::uuid AND p.version = ${claim.version}::uuid
            AND p.lease_token = ${claim.leaseToken}::uuid
            AND p.lease_expires_at > clock_timestamp() AND p.enabled
        FOR UPDATE OF p`) as LockedPolicy[]
    if (!policy) return false
    const [frozen] = await transaction`
        SELECT 1 AS frozen FROM app.app_state WHERE key = ${frozenKey}`
    if (frozen) return false
    if (!policy.host_enabled || !policy.host_has_domain) {
        // The host changed since the check was planned: no result, the lease ends.
        await transaction`
            UPDATE app.host_check_policies
            SET lease_token = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
            WHERE id = ${policy.id}::uuid`
        return false
    }
    const now = policy.now
    // A probe that observed another configuration than the one the state came from starts the
    // state over, and ends the open outage, as built-in monitoring does. No earlier revision is no
    // change: an imported policy continues its state with its first check here.
    const changed = policy.probe_revision !== null && policy.probe_revision !== observedRevision
    if (changed) {
        await transaction`
            UPDATE app.host_check_incidents
            SET closed_reason = 'policy_changed', closed_at = ${now}, recovery_started_at = NULL
            WHERE policy_id = ${policy.id}::uuid AND closed_reason IS NULL`
    }
    const previous = changed
        ? {
              state: 'unknown' as const,
              failureCount: 0,
              recoveryCount: 0,
              failureStartedAt: null,
              recoveryStartedAt: null,
          }
        : {
              state: policy.state,
              failureCount: policy.failure_count,
              recoveryCount: policy.recovery_count,
              failureStartedAt: policy.failure_started_at,
              recoveryStartedAt: policy.recovery_started_at,
          }
    const change = advanceState(
        previous,
        outcome,
        {
            failureThreshold: policy.failure_threshold,
            recoveryThreshold: policy.recovery_threshold,
        },
        now,
    )
    await transaction`
        INSERT INTO app.host_check_observations
            (policy_id, policy_version, checked_at, status, code, duration_ms, http_status)
        VALUES (${policy.id}::uuid, ${policy.version}::uuid, ${now}, ${outcome.status},
            ${outcome.code}, ${outcome.durationMs}, ${outcome.httpStatus})`
    const { transition } = change
    if (transition?.kind === 'outage') {
        await transaction`
            INSERT INTO app.host_check_incidents (policy_id, started_at, detected_at, failure_code)
            VALUES (${policy.id}::uuid, ${transition.firstObservedAt}, ${transition.confirmedAt},
                ${transition.code})`
    } else if (transition?.kind === 'recovery') {
        await transaction`
            UPDATE app.host_check_incidents
            SET recovery_started_at = ${transition.firstObservedAt},
                recovered_at = ${transition.confirmedAt}, recovery_code = ${transition.code},
                closed_reason = 'recovered', closed_at = ${transition.confirmedAt}
            WHERE policy_id = ${policy.id}::uuid AND closed_reason IS NULL`
    } else if (previous.state === 'unhealthy') {
        await transaction`
            UPDATE app.host_check_incidents
            SET recovery_started_at = ${change.snapshot.recoveryStartedAt}
            WHERE policy_id = ${policy.id}::uuid AND closed_reason IS NULL`
    }
    await prunePolicyHistory(transaction, {
        id: policy.id,
        retentionDays: policy.retention_days,
        sampleLimit: policy.sample_limit,
        incidentLimit: policy.incident_limit,
    })
    const { snapshot } = change
    const updated = await transaction`
        UPDATE app.host_check_policies
        SET state = ${snapshot.state}, failure_count = ${snapshot.failureCount},
            recovery_count = ${snapshot.recoveryCount},
            failure_started_at = ${snapshot.failureStartedAt},
            recovery_started_at = ${snapshot.recoveryStartedAt},
            probe_revision = ${observedRevision}, last_checked_at = ${now},
            last_outcome = ${outcome.status},
            last_code = ${outcome.code},
            last_duration_ms = ${outcome.durationMs}, last_http_status = ${outcome.httpStatus},
            lease_token = NULL, lease_expires_at = NULL,
            next_check_at = date_bin(
                make_interval(secs => interval_seconds), clock_timestamp(), next_check_at
            ) + make_interval(secs => interval_seconds),
            updated_at = clock_timestamp()
        WHERE id = ${policy.id}::uuid AND version = ${claim.version}::uuid
            AND lease_token = ${claim.leaseToken}::uuid AND lease_expires_at > clock_timestamp()
        RETURNING id`
    // The lease expired while the result was prepared: roll everything back.
    if (updated.length === 0) throw new LeaseExpired()
    return true
}

class LeaseExpired extends Error {}
