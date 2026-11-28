import { expect, test } from 'bun:test'

import { InvalidExport, UnsupportedExport } from '../server/monitoring/handoff-format.ts'
import { refusalOf } from '../server/monitoring/handoff.ts'

test('A format violation is an invalid export, an unknown format an unsupported one', () => {
    expect(refusalOf(new InvalidExport('Part 4 row 2: invalid domain'))).toEqual({
        reason: 'invalidExport',
        detail: 'Part 4 row 2: invalid domain',
    })
    expect(refusalOf(new UnsupportedExport('Part 0 is a manifest of another format'))).toEqual({
        reason: 'unsupportedFormat',
        detail: 'Part 0 is a manifest of another format',
    })
    expect(
        refusalOf(new InvalidExport('The app already holds rows', 'importFailed')),
    ).toMatchObject({ reason: 'importFailed' })
})

test('A refused row is an invalid export and names the SQLSTATE, never a value', () => {
    for (const errno of ['22P02', '23505', '23514']) {
        const refusal = refusalOf(
            Object.assign(new Error('invalid input value "secret.example"'), { errno }),
        )
        expect(refusal).toEqual({
            reason: 'invalidExport',
            detail: `The database refused a row (SQLSTATE ${errno})`,
        })
    }
})

test('A storage failure that no retry fixes is a failed import, and a transient one is retried', () => {
    for (const code of ['42P01', '42703', '54000', '0A000', 'XX000']) {
        expect(refusalOf(Object.assign(new Error('x'), { code }))).toEqual({
            reason: 'importFailed',
            detail: `The database could not store the export (SQLSTATE ${code})`,
        })
    }
    // Connection loss, deadlocks, resource exhaustion, a shutdown and plain errors are transient.
    for (const code of ['08006', '40001', '40P01', '53100', '53300', '57P01', '55P03']) {
        expect(refusalOf(Object.assign(new Error('x'), { code }))).toBeUndefined()
    }
    expect(refusalOf(new Error('socket closed'))).toBeUndefined()
    expect(refusalOf('not an error')).toBeUndefined()
})

test('The detail is one printable line of at most 500 characters', () => {
    const refusal = refusalOf(new InvalidExport(`Part 1\nrow\t2 ä\u0000 ${'x'.repeat(900)}`))
    expect(refusal?.detail).toMatch(/^[\x20-\x7e]{1,500}$/u)
    expect(refusal?.detail?.startsWith('Part 1 row 2 ')).toBe(true)
    expect(refusalOf(new InvalidExport('\n ä '))?.detail).toBe(undefined)
})
