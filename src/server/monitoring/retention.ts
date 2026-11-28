import type { SQL, TransactionSQL } from 'bun'

import { MONITORING_LIMITS } from '@/lib/monitoring/config.ts'

import { frozenKey, lockEngineShared } from './state.ts'

export interface RetainedPolicy {
    id: string
    retentionDays: number
    sampleLimit: number
    incidentLimit: number
}

type Executor = SQL | TransactionSQL

/**
 * Delete what one policy's own limits no longer keep, at most one bounded page per kind: samples
 * older than the retention days or beyond the sample limit, and closed outages older than the
 * retention days or beyond the incident limit. Open outages count against the limit and are never
 * deleted. A policy that is far over its limits shrinks over several checks, not in one.
 */
export async function prunePolicyHistory(executor: Executor, policy: RetainedPolicy) {
    const limit = MONITORING_LIMITS.retentionDeleteLimit
    // Separate capped pages in one command, so the page of one kind cannot starve the other.
    await executor`
        WITH pruned_observations AS (
            DELETE FROM app.host_check_observations AS observation
            USING (
                SELECT id FROM app.host_check_observations
                WHERE policy_id = ${policy.id}::uuid
                    AND checked_at < clock_timestamp() - ${policy.retentionDays} * interval '1 day'
                UNION
                (SELECT id FROM app.host_check_observations
                 WHERE policy_id = ${policy.id}::uuid
                 ORDER BY checked_at DESC, id DESC OFFSET ${policy.sampleLimit})
                LIMIT ${limit}
            ) expired WHERE observation.id = expired.id
            RETURNING observation.id
        )
        DELETE FROM app.host_check_incidents AS incident
        USING (
            SELECT id FROM app.host_check_incidents
            WHERE policy_id = ${policy.id}::uuid AND closed_reason IS NOT NULL
                AND closed_at < clock_timestamp() - ${policy.retentionDays} * interval '1 day'
            UNION
            (SELECT id FROM app.host_check_incidents
             WHERE policy_id = ${policy.id}::uuid AND closed_reason IS NOT NULL
             ORDER BY closed_at DESC, id DESC
             OFFSET greatest(${policy.incidentLimit} - (
                 SELECT count(*) FROM app.host_check_incidents
                 WHERE policy_id = ${policy.id}::uuid AND closed_reason IS NULL
             ), 0))
            LIMIT ${limit}
        ) expired WHERE incident.id = expired.id
            AND (SELECT count(*) FROM pruned_observations) >= 0`
}

/**
 * One bounded sweep over every policy. Each policy keeps at most its own limits, and the shares of
 * all policies together stay under the global ceilings: with 1,000 policies each keeps 100
 * samples at most, never fewer than one. Deletes at most one page per kind. Nothing is deleted
 * while the engine is frozen; the result is false then.
 */
export async function sweepHistory(sql: SQL): Promise<boolean> {
    return sql.begin(async (transaction) => {
        await lockEngineShared(transaction)
        const [frozen] = await transaction`
            SELECT 1 AS frozen FROM app.app_state WHERE key = ${frozenKey}`
        if (frozen) return false
        const limit = MONITORING_LIMITS.retentionDeleteLimit
        // Fix each policy's cutoff and overflow boundary before scanning its oldest page.
        await transaction`
            WITH policy AS MATERIALIZED (
                SELECT budget.id, budget.policy_count,
                    clock_timestamp() - budget.retention_days * interval '1 day' AS cutoff,
                    boundary.checked_at AS boundary_at, boundary.id AS boundary_id
                FROM (
                    SELECT id, retention_days, count(*) OVER () AS policy_count,
                        least(sample_limit,
                            greatest(${MONITORING_LIMITS.maxObservations} / count(*) OVER (), 1)
                        ) AS sample_budget
                    FROM app.host_check_policies
                ) budget
                LEFT JOIN LATERAL (
                    SELECT checked_at, id FROM app.host_check_observations
                    WHERE policy_id = budget.id
                    ORDER BY checked_at DESC, id DESC
                    OFFSET budget.sample_budget LIMIT 1
                ) boundary ON true
            )
            DELETE FROM app.host_check_observations AS observation
            WHERE observation.id = ANY(array(
                SELECT expired.id
                FROM policy
                CROSS JOIN LATERAL (
                    SELECT o.id, row_number() OVER (ORDER BY o.checked_at, o.id) AS slot
                    FROM app.host_check_observations o
                    WHERE o.policy_id = policy.id
                        AND o.checked_at <= greatest(policy.cutoff, policy.boundary_at)
                        AND (
                            o.checked_at < policy.cutoff
                            OR (o.checked_at, o.id) <= (policy.boundary_at, policy.boundary_id)
                        )
                    ORDER BY o.checked_at, o.id
                    LIMIT greatest(
                        ${MONITORING_LIMITS.retentionPolicyPageSize},
                        ${limit} / policy.policy_count
                    )
                ) expired
                ORDER BY expired.slot, policy.id
                LIMIT ${limit}
            ))`
        // Open outages consume their policy's share but are never selected for deletion.
        await transaction`
            DELETE FROM app.host_check_incidents AS incident
            USING (
                SELECT id FROM (
                    SELECT i.id, i.policy_id, i.closed_at, p.retention_days,
                        row_number() OVER (
                            PARTITION BY i.policy_id ORDER BY i.closed_at DESC, i.id DESC
                        ) AS policy_rank,
                        row_number() OVER (
                            PARTITION BY i.policy_id ORDER BY i.closed_at, i.id
                        ) AS slot,
                        greatest(
                            least(p.incident_limit, greatest(${MONITORING_LIMITS.maxIncidents} / (
                                SELECT count(*) FROM app.host_check_policies
                            ), 1)) - CASE WHEN opened.id IS NULL THEN 0 ELSE 1 END,
                            0
                        ) AS incident_budget
                    FROM app.host_check_incidents i
                    JOIN app.host_check_policies p ON p.id = i.policy_id
                    LEFT JOIN app.host_check_incidents opened
                        ON opened.policy_id = i.policy_id AND opened.closed_reason IS NULL
                    WHERE i.closed_reason IS NOT NULL
                ) ranked
                WHERE closed_at < clock_timestamp() - retention_days * interval '1 day'
                    OR policy_rank > incident_budget
                ORDER BY slot, policy_id
                LIMIT ${limit}
            ) expired WHERE incident.id = expired.id`
        // A host that no complete listing has contained for long takes its policy and history along.
        await transaction`
            DELETE FROM app.host_check_policies
            WHERE id IN (
                SELECT p.id FROM app.host_check_policies p
                JOIN app.proxy_hosts h ON h.host_id = p.proxy_host_id
                WHERE h.missing_since < clock_timestamp()
                    - ${MONITORING_LIMITS.missingHostDays} * interval '1 day'
                ORDER BY h.missing_since
                LIMIT ${MONITORING_LIMITS.retentionPolicyPageSize}
            )`
        await transaction`
            DELETE FROM app.proxy_hosts h
            WHERE h.missing_since < clock_timestamp()
                - ${MONITORING_LIMITS.missingHostDays} * interval '1 day'
                AND NOT EXISTS (
                    SELECT 1 FROM app.host_check_policies p WHERE p.proxy_host_id = h.host_id
                )`
        return true
    })
}
