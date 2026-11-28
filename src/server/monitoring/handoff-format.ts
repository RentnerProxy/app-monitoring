import { MONITORING_BOUNDS, MONITORING_LIMITS, OUTCOME_CODES } from '@/lib/monitoring/config.ts'

/**
 * The legacy handoff export `rentnerproxy.monitoring` version 1 that built-in monitoring hands
 * over, and its validation. Part 0 is the manifest, the policy parts follow, then the observation
 * parts, then the incident parts, and the last part is the end part with the row counts. Each row
 * is an array in the manifest's column order. Nothing is trusted: a part that does not match this
 * description fails the whole import, and the platform keeps built-in monitoring.
 */
export const handoffFormat = 'rentnerproxy.monitoring'
export const handoffVersion = 1

export const handoffColumns = {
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

export type RowKind = keyof typeof handoffColumns
const kinds = Object.keys(handoffColumns) as RowKind[]

/** One validated row, in manifest column order, ready for a JSON array of the database insert. */
export type ExportRow = (string | number | boolean | null)[]

/** The parsed content of one part. */
export type ParsedPart = { kind: 'manifest' | 'end' } | { kind: RowKind; rows: ExportRow[] }

/**
 * The export does not match the format. Messages carry a position and a column, never values: the
 * platform shows them to administrators when the app refuses the export.
 */
export class InvalidExport extends Error {
    constructor(
        message: string,
        /** The reason the app gives the platform when it aborts the handoff. */
        readonly abortReason:
            'invalidExport' | 'unsupportedFormat' | 'importFailed' = 'invalidExport',
    ) {
        super(message)
        this.name = 'InvalidExport'
    }
}

/** The export is of a format, a version or a column layout this app does not know. */
export class UnsupportedExport extends InvalidExport {
    constructor(message: string) {
        super(message, 'unsupportedFormat')
        this.name = 'UnsupportedExport'
    }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const hostId = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const domain = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/u
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u
const states = ['unknown', 'healthy', 'unhealthy'] as const
const failureCodes = [
    'unexpected_status',
    'upstream_unreachable',
    'upstream_timeout',
    'upstream_dns_failed',
    'tls_failed',
] as const
const closedReasons = ['recovered', 'policy_changed', 'monitoring_disabled'] as const

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]) {
    const own = Object.keys(value)
    return own.length === keys.length && keys.every((key) => own.includes(key))
}

/** A cell checker: the column is named in the error, the value never. */
class Cells {
    constructor(
        private readonly row: unknown[],
        private readonly names: readonly string[],
        private readonly where: string,
    ) {}

    private fail(index: number): never {
        throw new InvalidExport(`${this.where}: invalid ${this.names[index]}`)
    }

    private value(index: number) {
        return this.row[index]
    }

    id(index: number) {
        const value = this.value(index)
        if (typeof value !== 'string' || !uuid.test(value)) this.fail(index)
        return value
    }

    text(index: number, pattern: RegExp, maxLength = 64) {
        const value = this.value(index)
        if (typeof value !== 'string' || value.length > maxLength || !pattern.test(value)) {
            this.fail(index)
        }
        return value
    }

    oneOf<T extends string>(index: number, allowed: readonly T[]): T {
        const value = this.value(index)
        if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
            this.fail(index)
        }
        return value as T
    }

    flag(index: number) {
        const value = this.value(index)
        if (typeof value !== 'boolean') this.fail(index)
        return value
    }

    integer(index: number, min: number, max: number) {
        const value = this.value(index)
        if (
            typeof value !== 'number' ||
            !Number.isSafeInteger(value) ||
            value < min ||
            value > max
        ) {
            this.fail(index)
        }
        return value
    }

    time(index: number) {
        const value = this.value(index)
        if (
            typeof value !== 'string' ||
            !timestamp.test(value) ||
            Number.isNaN(Date.parse(value))
        ) {
            this.fail(index)
        }
        return value
    }

    /** Null, or what the checker accepts. */
    optional<T>(index: number, read: (index: number) => T): T | null {
        return this.value(index) === null ? null : read(index)
    }
}

function policyRow(row: unknown[], where: string): ExportRow {
    const cells = new Cells(row, handoffColumns.policies, where)
    const [interval, timeout, status, failures, recoveries, days, samples, incidents] = [
        MONITORING_BOUNDS.intervalSeconds,
        MONITORING_BOUNDS.timeoutMs,
        MONITORING_BOUNDS.expectedStatus,
        MONITORING_BOUNDS.failureThreshold,
        MONITORING_BOUNDS.recoveryThreshold,
        MONITORING_BOUNDS.retentionDays,
        MONITORING_BOUNDS.sampleLimit,
        MONITORING_BOUNDS.incidentLimit,
    ]
    const failureThreshold = cells.integer(7, ...failures)
    const recoveryThreshold = cells.integer(8, ...recoveries)
    const state = cells.oneOf(13, states)
    const failureCount = cells.integer(14, 0, failureThreshold)
    const recoveryCount = cells.integer(15, 0, recoveryThreshold)
    const failureStartedAt = cells.optional(16, (index) => cells.time(index))
    const recoveryStartedAt = cells.optional(17, (index) => cells.time(index))
    // The database keeps a streak and its start together.
    if ((failureCount === 0) !== (failureStartedAt === null)) {
        throw new InvalidExport(`${where}: failure streak and start disagree`)
    }
    if ((recoveryCount === 0) !== (recoveryStartedAt === null)) {
        throw new InvalidExport(`${where}: recovery streak and start disagree`)
    }
    return [
        cells.id(0),
        cells.text(1, hostId),
        cells.text(2, domain, 253),
        cells.flag(3),
        cells.integer(4, ...interval),
        cells.integer(5, ...timeout),
        cells.integer(6, ...status),
        failureThreshold,
        recoveryThreshold,
        cells.integer(9, ...days),
        cells.integer(10, ...samples),
        cells.integer(11, ...incidents),
        cells.id(12),
        state,
        failureCount,
        recoveryCount,
        failureStartedAt,
        recoveryStartedAt,
        cells.optional(18, (index) => cells.time(index)),
        cells.optional(19, (index) => cells.oneOf(index, states)),
        cells.optional(20, (index) => cells.oneOf(index, OUTCOME_CODES)),
        cells.optional(21, (index) => cells.integer(index, 0, 12_000)),
        cells.optional(22, (index) => cells.integer(index, 100, 599)),
        cells.time(23),
        cells.time(24),
        cells.time(25),
    ]
}

function observationRow(row: unknown[], where: string): ExportRow {
    const cells = new Cells(row, handoffColumns.observations, where)
    return [
        cells.id(0),
        cells.id(1),
        cells.id(2),
        cells.time(3),
        cells.oneOf(4, states),
        cells.oneOf(5, OUTCOME_CODES),
        cells.optional(6, (index) => cells.integer(index, 0, 12_000)),
        cells.optional(7, (index) => cells.integer(index, 100, 599)),
    ]
}

function incidentRow(row: unknown[], where: string): ExportRow {
    const cells = new Cells(row, handoffColumns.incidents, where)
    const closedReason = cells.optional(8, (index) => cells.oneOf(index, closedReasons))
    const closedAt = cells.optional(9, (index) => cells.time(index))
    const recoveredAt = cells.optional(5, (index) => cells.time(index))
    const recoveryCode = cells.optional(7, (index) => cells.oneOf(index, ['expected_status']))
    const recoveryStartedAt = cells.optional(4, (index) => cells.time(index))
    // An open outage has no end; a recovered one has all of its recovery.
    if ((closedReason === null) !== (closedAt === null)) {
        throw new InvalidExport(`${where}: closing reason and time disagree`)
    }
    const recovered = closedReason === 'recovered'
    if (
        recovered !== (recoveredAt !== null) ||
        recovered !== (recoveryCode !== null) ||
        (recovered && recoveryStartedAt === null)
    ) {
        throw new InvalidExport(`${where}: recovery columns disagree with the closing reason`)
    }
    return [
        cells.id(0),
        cells.id(1),
        cells.time(2),
        cells.time(3),
        recoveryStartedAt,
        recoveredAt,
        cells.oneOf(6, failureCodes),
        recoveryCode,
        closedReason,
        closedAt,
    ]
}

const rowReaders = {
    policies: policyRow,
    observations: observationRow,
    incidents: incidentRow,
} as const

export interface ExportSummary {
    counts: Record<RowKind, number>
    /** Policies whose timeout is above the probe contract's cap: they are probed with the cap. */
    timeoutsAboveCap: number
}

/**
 * Check the parts of one export in sequence order, as they are read. `finish` proves that the whole
 * export arrived: the manifest, the end part with the row counts of what was read, and the order.
 */
export function createExportReader(probeTimeoutCapMs: number) {
    let sequence = 0
    let last = 0
    let ended = false
    const counts: Record<RowKind, number> = { policies: 0, observations: 0, incidents: 0 }
    const seen = { policies: new Set<string>(), hosts: new Set<string>() }
    let timeoutsAboveCap = 0

    function manifest(part: Record<string, unknown>) {
        // A manifest of another format or version is one this app cannot read at all.
        if (
            typeof part.format === 'string' &&
            (part.format !== handoffFormat || part.version !== handoffVersion)
        ) {
            throw new UnsupportedExport('Part 0 is a manifest of another format or version')
        }
        if (
            !hasKeys(part, ['format', 'version', 'kind', 'columns']) ||
            part.format !== handoffFormat ||
            part.version !== handoffVersion
        ) {
            throw new InvalidExport('Part 0 is not a manifest of this format and version')
        }
        const { columns } = part
        if (
            !isObject(columns) ||
            !hasKeys(columns, kinds) ||
            !kinds.every((kind) => {
                const own = columns[kind]
                return (
                    Array.isArray(own) &&
                    own.length === handoffColumns[kind].length &&
                    own.every((name, index) => name === handoffColumns[kind][index])
                )
            })
        ) {
            throw new UnsupportedExport('The manifest columns differ from the version 1 columns')
        }
    }

    function rows(kind: RowKind, part: Record<string, unknown>, where: string): ExportRow[] {
        if (
            !hasKeys(part, ['kind', 'rows']) ||
            !Array.isArray(part.rows) ||
            part.rows.length === 0
        ) {
            throw new InvalidExport(`${where}: malformed row part`)
        }
        const width = handoffColumns[kind].length
        const read = rowReaders[kind]
        return part.rows.map((row: unknown, index): ExportRow => {
            if (!Array.isArray(row) || row.length !== width) {
                throw new InvalidExport(`${where}: row ${index} does not have ${width} columns`)
            }
            const checked = read(row, `${where} row ${index}`)
            counts[kind] += 1
            if (kind === 'policies') {
                const [id, host, , , , timeout] = checked as [
                    string,
                    string,
                    string,
                    boolean,
                    number,
                    number,
                ]
                if (seen.policies.has(id) || seen.hosts.has(host)) {
                    throw new InvalidExport(`${where} row ${index}: duplicate policy or host`)
                }
                seen.policies.add(id)
                seen.hosts.add(host)
                if (counts.policies > MONITORING_LIMITS.maxPolicies) {
                    throw new InvalidExport(`${where}: more policies than the app supports`)
                }
                if (timeout > probeTimeoutCapMs) timeoutsAboveCap += 1
            }
            return checked
        })
    }

    return {
        accept(part: unknown): ParsedPart {
            const where = `Part ${sequence}`
            if (ended) throw new InvalidExport(`${where}: a part follows the end part`)
            if (!isObject(part) || typeof part.kind !== 'string') {
                throw new InvalidExport(`${where}: not a part`)
            }
            const kind = part.kind
            try {
                if (sequence === 0) {
                    if (kind !== 'manifest') throw new InvalidExport(`${where}: no manifest first`)
                    manifest(part)
                    return { kind: 'manifest' }
                }
                if (kind === 'manifest') throw new InvalidExport(`${where}: a second manifest`)
                if (kind === 'end') {
                    if (
                        !hasKeys(part, ['kind', 'counts']) ||
                        !isObject(part.counts) ||
                        !hasKeys(part.counts, kinds) ||
                        !kinds.every(
                            (name) =>
                                part.counts &&
                                (part.counts as Record<string, unknown>)[name] === counts[name],
                        )
                    ) {
                        throw new InvalidExport(
                            `${where}: the end part counts differ from the rows read`,
                        )
                    }
                    ended = true
                    return { kind: 'end' }
                }
                const index = kinds.indexOf(kind as RowKind)
                if (index < 0) throw new InvalidExport(`${where}: unknown part kind`)
                // Policies, then observations, then incidents: a row can name its policy.
                if (index < last) throw new InvalidExport(`${where}: out of order`)
                last = index
                return { kind: kind as RowKind, rows: rows(kind as RowKind, part, where) }
            } finally {
                sequence += 1
            }
        },

        /** Throws unless the manifest and the end part were read. */
        finish(): ExportSummary {
            if (!ended) throw new InvalidExport('The export has no end part')
            return { counts: { ...counts }, timeoutsAboveCap }
        },
    }
}
