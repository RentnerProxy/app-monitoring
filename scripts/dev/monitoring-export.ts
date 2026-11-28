import { createHash } from 'node:crypto'

/**
 * Parts of a legacy handoff export `rentnerproxy.monitoring` version 1, as built-in monitoring
 * writes them: the manifest, the row parts of each kind in order and the end part with the counts.
 * Rows are the arrays of the manifest's column order. The stub platform serves these parts.
 */
const columns = {
    policies: [
        'id',
        'proxyHostId',
        'domain',
        'enabled',
        'intervalSeconds',
        'timeoutMs',
        'expectedStatus',
        'failureThreshold',
        'recoveryThreshold',
        'retentionDays',
        'sampleLimit',
        'incidentLimit',
        'version',
        'state',
        'failureCount',
        'recoveryCount',
        'failureStartedAt',
        'recoveryStartedAt',
        'lastCheckedAt',
        'lastOutcome',
        'lastCode',
        'lastDurationMs',
        'lastHttpStatus',
        'nextCheckAt',
        'createdAt',
        'updatedAt',
    ],
    observations: [
        'id',
        'policyId',
        'policyVersion',
        'checkedAt',
        'status',
        'code',
        'durationMs',
        'httpStatus',
    ],
    incidents: [
        'id',
        'policyId',
        'startedAt',
        'detectedAt',
        'recoveryStartedAt',
        'recoveredAt',
        'failureCode',
        'recoveryCode',
        'closedReason',
        'closedAt',
    ],
} as const

type Value = string | number | boolean | null
export type ExportKind = keyof typeof columns
export type ExportRows = Partial<Record<ExportKind, Value[][]>>

export const exportColumns = columns

/**
 * Cut rows into parts in export order. `rowsPerPart` stands in for the byte limit of the real
 * export, so that a test can exercise several parts of one kind.
 */
export function buildMonitoringExport(rows: ExportRows = {}, rowsPerPart = 100): unknown[] {
    // Zero or a fraction never advances the loop below: refuse it before it fills the memory.
    if (!Number.isSafeInteger(rowsPerPart) || rowsPerPart < 1) {
        throw new RangeError('rowsPerPart must be a positive safe integer')
    }
    const kinds = Object.keys(columns) as ExportKind[]
    const parts: unknown[] = [
        {
            format: 'rentnerproxy.monitoring',
            version: 1,
            kind: 'manifest',
            columns: Object.fromEntries(kinds.map((kind) => [kind, [...columns[kind]]])),
        },
    ]
    for (const kind of kinds) {
        const own = rows[kind] ?? []
        for (let index = 0; index < own.length; index += rowsPerPart) {
            parts.push({ kind, rows: own.slice(index, index + rowsPerPart) })
        }
    }
    parts.push({
        kind: 'end',
        counts: Object.fromEntries(kinds.map((kind) => [kind, (rows[kind] ?? []).length])),
    })
    return parts
}

/** The opaque digest the platform derives from the domain and the ordered part hashes. */
export function exportDigest(domain: string, parts: readonly unknown[]) {
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
    return sha256(
        [
            'rentnerproxy-legacy-feature-handoff-v1',
            domain,
            String(parts.length),
            ...parts.map((part) => sha256(JSON.stringify(part))),
        ].join('\n'),
    )
}
