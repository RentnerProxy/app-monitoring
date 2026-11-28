import type { SQL, TransactionSQL } from 'bun'

import type { ExportRow, RowKind } from './handoff-format.ts'
import type { AbortReason } from './platform.ts'

export const handoffKey = 'handoff.monitoring'

/**
 * The progress of the legacy handoff, kept in the app database next to the rows it imports.
 *
 * - `imported`: every row of the export with this digest is in the tables, in one transaction. The
 *   platform has not yet been told. A restart commits the same digest, or imports a replaced export
 *   again.
 * - `committed`: the platform transferred ownership. From here on the engine runs and incidents
 *   are published, and the import never runs again.
 * - `failed`: the export does not match the format or the app's limits. Nothing of it was kept.
 *   With `detail.abort` the platform has not yet been told that the app refuses it, and the abort
 *   is repeated under the same key until the platform confirms. Without it the platform committed
 *   a handoff this app did not import: nothing can be given back and the app stays idle.
 * - `refused`: the platform confirmed the abort for `digest`, so built-in monitoring owns the
 *   domain again. The engine stays frozen. The same digest is never read again, and another one is
 *   looked at only after a pause, so that an export that stays invalid does not loop.
 *
 * No record means that the app has not started the handoff.
 */
export interface HandoffRecord {
    phase: 'imported' | 'committed' | 'failed' | 'refused'
    digest: string | null
    /** What the import read, or why it failed or was refused. Never values of rows. */
    detail: Record<string, unknown>
    at: string
}

/** What the platform is told when the app refuses an export. It never holds a value of a row. */
export interface AbortInput {
    reason: AbortReason
    detail: string | undefined
}

/** The abort the record keeps, repeated unchanged until the platform confirms it. */
export function recordedAbort(record: HandoffRecord | null): AbortInput | undefined {
    if (record?.phase !== 'failed' && record?.phase !== 'refused') return undefined
    const { abort } = record.detail as { abort?: { reason?: unknown; detail?: unknown } }
    if (
        typeof abort?.reason !== 'string' ||
        !['invalidExport', 'unsupportedFormat', 'importFailed', 'other'].includes(abort.reason)
    ) {
        return undefined
    }
    return {
        reason: abort.reason as AbortReason,
        detail: typeof abort.detail === 'string' ? abort.detail : undefined,
    }
}

type Executor = SQL | TransactionSQL

export async function readHandoffRecord(executor: Executor): Promise<HandoffRecord | null> {
    const [row] = await executor`SELECT value FROM app.app_state WHERE key = ${handoffKey}`
    if (!row) return null
    const value = (row.value ?? {}) as Partial<HandoffRecord>
    const { phase } = value
    // A record that names no known phase must never read as "not started": the next import would
    // discard rows it believes it wrote itself.
    if (
        phase !== 'imported' &&
        phase !== 'committed' &&
        phase !== 'failed' &&
        phase !== 'refused'
    ) {
        throw new Error('The handoff record is unreadable')
    }
    return {
        phase,
        digest: value.digest ?? null,
        detail: value.detail ?? {},
        at: String(value.at),
    }
}

export async function writeHandoffRecord(executor: Executor, record: Omit<HandoffRecord, 'at'>) {
    const value = JSON.stringify({ ...record, at: new Date().toISOString() })
    await executor`
        INSERT INTO app.app_state (key, value) VALUES (${handoffKey}, ${value}::text::jsonb)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`
}

/** Whether any monitoring row exists: the import only takes over empty tables. */
export async function hasMonitoringRows(executor: Executor) {
    const [row] = await executor`
        SELECT EXISTS (SELECT 1 FROM app.host_check_policies) AS present`
    return row?.present === true
}

/**
 * Remove what an earlier import of another export left, and the assertions made for it. The
 * policies carry their observations and incidents with them.
 */
export async function discardImport(executor: Executor) {
    await executor`DELETE FROM app.host_check_policies`
    await executor`DELETE FROM app.incident_outbox`
}

/**
 * Insert the rows of one validated part. One jsonb array element is one row in manifest order, and no default applies: the IDs, versions
 * and timestamps stay as exported. The lease, the probe revision and the `imported` mark are the
 * only values the app sets itself: a continued outage is marked, and no baseline revision exists.
 */
export async function insertRows(executor: Executor, kind: RowKind, rows: readonly ExportRow[]) {
    const json = JSON.stringify(rows)
    switch (kind) {
        case 'policies':
            await executor`
                INSERT INTO app.host_check_policies (
                    id, proxy_host_id, domain, enabled, interval_seconds, timeout_ms,
                    expected_status, failure_threshold, recovery_threshold, retention_days,
                    sample_limit, incident_limit, version, state, failure_count, recovery_count,
                    failure_started_at, recovery_started_at, last_checked_at, last_outcome,
                    last_code, last_duration_ms, last_http_status, next_check_at, created_at,
                    updated_at
                )
                SELECT (r->>0)::uuid, r->>1, r->>2, (r->>3)::boolean, (r->>4)::integer,
                    (r->>5)::integer, (r->>6)::integer, (r->>7)::integer, (r->>8)::integer,
                    (r->>9)::integer, (r->>10)::integer, (r->>11)::integer, (r->>12)::uuid,
                    r->>13, (r->>14)::integer, (r->>15)::integer, (r->>16)::timestamptz,
                    (r->>17)::timestamptz, (r->>18)::timestamptz, r->>19, r->>20,
                    (r->>21)::integer, (r->>22)::integer, (r->>23)::timestamptz,
                    (r->>24)::timestamptz, (r->>25)::timestamptz
                FROM jsonb_array_elements(${json}::text::jsonb) AS r`
            return
        case 'observations':
            await executor`
                INSERT INTO app.host_check_observations (
                    id, policy_id, policy_version, checked_at, status, code, duration_ms,
                    http_status
                )
                SELECT (r->>0)::uuid, (r->>1)::uuid, (r->>2)::uuid, (r->>3)::timestamptz, r->>4,
                    r->>5, (r->>6)::integer, (r->>7)::integer
                FROM jsonb_array_elements(${json}::text::jsonb) AS r`
            return
        case 'incidents':
            await executor`
                INSERT INTO app.host_check_incidents (
                    id, policy_id, started_at, detected_at, recovery_started_at, recovered_at,
                    failure_code, recovery_code, closed_reason, closed_at, imported
                )
                SELECT (r->>0)::uuid, (r->>1)::uuid, (r->>2)::timestamptz, (r->>3)::timestamptz,
                    (r->>4)::timestamptz, (r->>5)::timestamptz, r->>6, r->>7, r->>8,
                    (r->>9)::timestamptz, true
                FROM jsonb_array_elements(${json}::text::jsonb) AS r`
            return
    }
}

/** The rows the tables hold, to compare with what the export said it contained. */
export async function countRows(executor: Executor): Promise<Record<RowKind, number>> {
    const [row] = await executor`
        SELECT (SELECT count(*) FROM app.host_check_policies)::int AS policies,
            (SELECT count(*) FROM app.host_check_observations)::int AS observations,
            (SELECT count(*) FROM app.host_check_incidents)::int AS incidents`
    return {
        policies: Number(row?.policies),
        observations: Number(row?.observations),
        incidents: Number(row?.incidents),
    }
}
