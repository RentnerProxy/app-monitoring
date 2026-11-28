import { describe, expect, test } from 'bun:test'

import { buildMonitoringExport, exportColumns } from '../../scripts/dev/monitoring-export.ts'
import {
    createExportReader,
    handoffColumns,
    InvalidExport,
    type ExportRow,
} from '../server/monitoring/handoff-format.ts'
import { exportRows, ids, stamp } from './support/handoff.ts'

type Part = Record<string, unknown>
type Kind = 'policies' | 'observations' | 'incidents'

/** Feed every part to a reader and finish it, as the import does. */
function readAll(parts: readonly unknown[]) {
    const reader = createExportReader(8_000)
    for (const part of parts) reader.accept(part)
    return reader.finish()
}

function failure(parts: readonly unknown[]) {
    try {
        readAll(parts)
    } catch (error) {
        expect(error).toBeInstanceOf(InvalidExport)
        return (error as InvalidExport).message
    }
    throw new Error('The export was accepted')
}

const valid = () => buildMonitoringExport(exportRows(), 3) as Part[]

function rowsOf(parts: Part[], kind: Kind) {
    const part = parts.find((candidate) => candidate.kind === kind)
    return (part as { rows: ExportRow[] }).rows
}

/** Change the first row of a kind and say why the export is refused. */
function mutate(kind: Kind, change: (row: ExportRow) => void) {
    const parts = valid()
    change(rowsOf(parts, kind)[0]!)
    return failure(parts)
}

describe('the version 1 export', () => {
    test('The export columns of the app are the ones of the platform format', () => {
        expect(handoffColumns).toEqual(exportColumns)
    })

    test('A realistic export is accepted with its counts and the timeouts above the cap', () => {
        expect(readAll(valid())).toEqual({
            counts: { policies: 3, observations: 8, incidents: 3 },
            timeoutsAboveCap: 1,
        })
        // An export without rows is a valid export: a platform that never configured monitoring.
        expect(readAll(buildMonitoringExport())).toEqual({
            counts: { policies: 0, observations: 0, incidents: 0 },
            timeoutsAboveCap: 0,
        })
    })

    test('The parts are checked in order: manifest first, rows by kind, the end part last', () => {
        const parts = valid()
        expect(failure(parts.slice(1))).toContain('no manifest first')
        expect(failure(parts.slice(0, -1))).toBe('The export has no end part')
        expect(failure([...parts, parts.at(-1)])).toContain('follows the end part')
        // A part that is missing in the middle shows in the counts of the end part.
        expect(failure([parts[0], ...parts.slice(2)])).toContain('counts differ')
        // Observations before policies are out of order, and so is a second manifest.
        const observations = parts.find((part) => part.kind === 'observations')
        expect(failure([parts[0], observations, ...parts.slice(1)])).toContain('out of order')
        expect(failure([parts[0], parts[0], ...parts.slice(1)])).toContain('second manifest')
    })

    test('The manifest must be this format, this version and these columns', () => {
        const changes: ((manifest: Part) => void)[] = [
            (manifest) => (manifest.format = 'rentnerproxy.dns'),
            (manifest) => (manifest.version = 2),
            (manifest) => (manifest.extra = true),
            (manifest) => ((manifest.columns as Part).policies = ['id']),
            (manifest) => {
                const columns = (manifest.columns as Record<string, string[]>).incidents!
                ;[columns[0], columns[1]] = [columns[1]!, columns[0]!]
            },
            (manifest) => delete (manifest.columns as Part).incidents,
        ]
        for (const change of changes) {
            const parts = valid()
            change(parts[0]!)
            expect(failure(parts)).toMatch(/manifest/u)
        }
    })

    test('The end part has to count exactly the rows that were read', () => {
        for (const kind of ['policies', 'observations', 'incidents']) {
            const parts = valid()
            const end = parts.at(-1) as { counts: Record<string, number> }
            end.counts[kind] = end.counts[kind]! + 1
            expect(failure(parts)).toContain('counts differ')
        }
        const parts = valid()
        ;(parts.at(-1) as Part).counts = { policies: 3 }
        expect(failure(parts)).toContain('counts differ')
    })

    test('Rows of the wrong width, type, range or format are refused without echoing values', () => {
        expect(mutate('policies', (row) => row.pop())).toContain('columns')
        expect(mutate('policies', (row) => (row[0] = 'not-a-uuid'))).toContain('invalid id')
        expect(mutate('policies', (row) => (row[1] = 'Host With Spaces'))).toContain('proxyHostId')
        expect(mutate('policies', (row) => (row[2] = 'bad_domain'))).toContain('domain')
        expect(mutate('policies', (row) => (row[3] = 'true'))).toContain('enabled')
        expect(mutate('policies', (row) => (row[4] = 29))).toContain('intervalSeconds')
        expect(mutate('policies', (row) => (row[5] = 10_001))).toContain('timeoutMs')
        expect(mutate('policies', (row) => (row[5] = 1.5))).toContain('timeoutMs')
        expect(mutate('policies', (row) => (row[13] = 'broken'))).toContain('state')
        // A time without its microseconds could change an ordering: it is not accepted.
        expect(mutate('policies', (row) => (row[18] = stamp(1_000).slice(0, 19) + 'Z'))).toContain(
            'lastCheckedAt',
        )
        // A streak and its start belong together, as the database checks.
        expect(mutate('policies', (row) => (row[14] = 1))).toContain('failure streak')
        expect(mutate('policies', (row) => (row[20] = 'made_up_code'))).toContain('lastCode')
        expect(mutate('observations', (row) => (row[4] = 'flaky'))).toContain('status')
        expect(mutate('observations', (row) => (row[6] = -1))).toContain('durationMs')
        expect(mutate('incidents', (row) => (row[6] = 'expected_status'))).toContain('failureCode')
        // An outage that is closed needs its time, and a recovery all of its columns.
        expect(mutate('incidents', (row) => (row[9] = null))).toContain('closing reason')
        expect(mutate('incidents', (row) => (row[5] = null))).toContain('recovery columns')
        expect(mutate('policies', (row) => (row[2] = 'secret_value'))).not.toContain('secret_value')
    })

    test('A policy ID or a host that repeats is refused, and so are more policies than supported', () => {
        const parts = valid()
        const policies = rowsOf(parts, 'policies')
        const copy = structuredClone(policies[1]!)
        copy[0] = '01900000-0000-7000-8000-0000000000ff'
        policies.push(copy)
        ;(parts.at(-1) as { counts: Record<string, number> }).counts.policies = 4
        expect(failure(parts)).toContain('duplicate policy or host')

        const many: ExportRow[] = Array.from({ length: 1_001 }, (_, index) => {
            const row = structuredClone(exportRows().policies![0]!)
            row[0] = `01900000-0000-7000-8000-${String(index).padStart(12, '0')}`
            row[1] = `host-${index}`
            return row
        })
        expect(failure(buildMonitoringExport({ policies: many }, 500))).toContain('more policies')
    })

    test('A part of an unknown kind or without rows is refused', () => {
        const unknown = valid()
        unknown.splice(1, 0, { kind: 'secrets', rows: [] })
        expect(failure(unknown)).toContain('unknown part kind')
        const empty = valid()
        empty.splice(1, 0, { kind: 'policies', rows: [] })
        expect(failure(empty)).toContain('malformed')
        expect(failure([null])).toContain('not a part')
        expect(failure([{ kind: 'manifest' }])).toContain('manifest')
    })

    test('The IDs of the fixture are the ones the import has to keep', () => {
        expect(ids.openOutage).toMatch(/^[0-9a-f-]{36}$/u)
    })
})
