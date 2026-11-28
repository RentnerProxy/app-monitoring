import { expect, mock, test } from 'bun:test'

import type { SQL } from 'bun'

import { buildMonitoringExport } from '../../scripts/dev/monitoring-export.ts'
import { replaceHandoffExport } from '../../scripts/dev/platform-state.ts'
import { createCheckStore } from '../server/monitoring/checks.ts'
import { createHandoff } from '../server/monitoring/handoff.ts'
import { readHandoffRecord, writeHandoffRecord } from '../server/monitoring/handoff-store.ts'
import { createHostStore } from '../server/monitoring/hosts.ts'
import { createPolicyStore } from '../server/monitoring/policies.ts'
import { abortKey, type PlatformPorts } from '../server/monitoring/platform.ts'
import { isFrozen } from '../server/monitoring/state.ts'
import { adminUrl } from './support/database.ts'
import {
    exportRows,
    exportParts,
    ids,
    withHandoffHarness,
    type HandoffHarness,
} from './support/handoff.ts'
import { withDefaults } from '../lib/monitoring/settings.ts'

const linuxDatabaseTest = test.skipIf(process.platform !== 'linux' || !adminUrl)
const quick = { transient: 5, transientMax: 20, unavailable: 20, failed: 50, refused: 60_000 }

function utc(column: string) {
    return `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

/** The tables in the column order of the export, with the times written as the export writes them. */
async function dump(sql: SQL) {
    const policies = await sql.unsafe(`
        SELECT id, proxy_host_id, domain, enabled, interval_seconds, timeout_ms, expected_status,
            failure_threshold, recovery_threshold, retention_days, sample_limit, incident_limit,
            version, state, failure_count, recovery_count, ${utc('failure_started_at')} AS failure_started_at,
            ${utc('recovery_started_at')} AS recovery_started_at, ${utc('last_checked_at')} AS last_checked_at, last_outcome, last_code,
            last_duration_ms, last_http_status, ${utc('next_check_at')} AS next_check_at, ${utc('created_at')} AS created_at,
            ${utc('updated_at')} AS updated_at
        FROM app.host_check_policies ORDER BY id`)
    const observations = await sql.unsafe(`
        SELECT id, policy_id, policy_version, ${utc('checked_at')} AS checked_at, status, code, duration_ms,
            http_status
        FROM app.host_check_observations ORDER BY id`)
    const incidents = await sql.unsafe(`
        SELECT id, policy_id, ${utc('started_at')} AS started_at, ${utc('detected_at')} AS detected_at,
            ${utc('recovery_started_at')} AS recovery_started_at, ${utc('recovered_at')} AS recovered_at, failure_code, recovery_code,
            closed_reason, ${utc('closed_at')} AS closed_at
        FROM app.host_check_incidents ORDER BY id`)
    const rows = (result: unknown) =>
        (result as Record<string, unknown>[]).map((row) => Object.values(row))
    return {
        policies: rows(policies),
        observations: rows(observations),
        incidents: rows(incidents),
    }
}

/** The exported rows in the same order. */
function expected(options?: Parameters<typeof exportRows>[0]) {
    const rows = exportRows(options)
    const byId = (left: unknown[], right: unknown[]) =>
        String(left[0]).localeCompare(String(right[0]))
    return {
        policies: [...(rows.policies ?? [])].toSorted(byId),
        observations: [...(rows.observations ?? [])].toSorted(byId),
        incidents: [...(rows.incidents ?? [])].toSorted(byId),
    }
}

async function counts(sql: SQL) {
    const result = await dump(sql)
    return [result.policies.length, result.observations.length, result.incidents.length]
}

function newHandoff(
    harness: HandoffHarness,
    ports: PlatformPorts = harness.ports,
    delays: Parameters<typeof createHandoff>[0]['delays'] = quick,
) {
    const events: string[] = []
    const handoff = createHandoff({
        sql: harness.sql,
        ports,
        delays,
        log: (event) => events.push(event),
    })
    return { handoff, events }
}

async function outbox(sql: SQL) {
    const rows = await sql`
        SELECT incident_id, continuation, desired, delivered FROM app.incident_outbox`
    return rows as {
        incident_id: string
        continuation: boolean
        desired: string
        delivered: string | null
    }[]
}

linuxDatabaseTest(
    'The realistic export is imported 1:1 with its IDs, versions, microseconds and open outage',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            // The engine holds back before the platform is asked anything.
            expect(await isFrozen(sql)).toBe(true)
            expect(await handoff.step()).toBe('committed')

            expect(await dump(sql)).toEqual(expected())
            // Every exported column kept its value; the rows the platform keeps out stay empty.
            const [internal] = await sql`
                SELECT count(*) FILTER (WHERE probe_revision IS NOT NULL OR lease_token IS NOT NULL
                    OR lease_expires_at IS NOT NULL)::int AS internal
                FROM app.host_check_policies`
            expect(internal?.internal).toBe(0)
            const marks = await sql`SELECT id, imported FROM app.host_check_incidents`
            expect(marks.every((row: { imported: boolean }) => row.imported)).toBe(true)
            // The open outage is the one to continue; closed ones are history.
            expect(await outbox(sql)).toEqual([
                {
                    incident_id: ids.openOutage,
                    continuation: true,
                    desired: 'open',
                    delivered: null,
                },
            ])
            // All parts were read once, in order, and the platform committed exactly once.
            expect(state.handoff.partReads).toEqual(
                Array.from({ length: state.handoff.parts.length }, (_, index) => index),
            )
            expect(state.handoff.parts.length).toBeGreaterThan(6)
            expect(state.handoff.begins).toBe(1)
            expect(state.handoff.commits).toBe(1)
            expect(state.handoff.owner).toBe('committed')
            // Committed and thawed, with what the import saw on record.
            expect(await isFrozen(sql)).toBe(false)
            const record = await readHandoffRecord(sql)
            expect(record).toMatchObject({
                phase: 'committed',
                digest: state.handoff.digest,
                detail: { policies: 3, observations: 8, incidents: 3, timeoutsAboveCap: 1 },
            })
            // The timeout above the probe cap is kept as configured: the scheduler caps the probe.
            const [slow] =
                await sql`SELECT timeout_ms FROM app.host_check_policies WHERE id = ${ids.slowPolicy}::uuid`
            expect(slow?.timeout_ms).toBe(10_000)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A second run is a no-op, also after a restart: nothing is read, begun or committed again',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            const first = newHandoff(harness)
            await first.handoff.prepare()
            expect(await first.handoff.step()).toBe('committed')
            const before = await dump(sql)
            const reads = [...state.handoff.partReads]
            const calls = new Map(state.calls)

            // The same process, and a fresh one as after a restart.
            expect(await first.handoff.step()).toBe('committed')
            const restarted = newHandoff(harness)
            await restarted.handoff.prepare()
            expect(await restarted.handoff.committed()).toBe(true)
            expect(await restarted.handoff.step()).toBe('committed')

            expect(await dump(sql)).toEqual(before)
            expect(state.handoff.partReads).toEqual(reads)
            expect(state.handoff.begins).toBe(1)
            expect(state.handoff.commits).toBe(1)
            expect(state.calls).toEqual(calls)
            expect(await isFrozen(sql)).toBe(false)
        })
    },
    30_000,
)

const crashes = [
    { name: 'before the platform answers the inspection', operation: 'getLegacyHandoff', skip: 0 },
    { name: 'before the export is fixed', operation: 'beginLegacyHandoff', skip: 0 },
    { name: 'before the first part', operation: 'readLegacyHandoffPart', skip: 0 },
    { name: 'between two policy parts', operation: 'readLegacyHandoffPart', skip: 2 },
    { name: 'between two observation parts', operation: 'readLegacyHandoffPart', skip: 4 },
    { name: 'before the last part', operation: 'readLegacyHandoffPart', skip: 100 },
] as const

for (const crash of crashes) {
    linuxDatabaseTest(
        `A failure ${crash.name} leaves nothing behind and the retry imports once`,
        async () => {
            await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
                const { sql, core, state } = harness
                const { handoff } = newHandoff(harness)
                await handoff.prepare()
                const last = exportParts().length - 1
                core.failOperation(crash.operation, {
                    status: 500,
                    skip: crash.skip === 100 ? last : crash.skip,
                })
                await expect(handoff.step()).rejects.toThrow()
                // Not a single row of the half import, no record, and the engine stays held back.
                expect(await counts(sql)).toEqual([0, 0, 0])
                expect(await readHandoffRecord(sql)).toBeNull()
                expect(await isFrozen(sql)).toBe(true)
                expect(state.handoff.commits).toBe(0)

                expect(await handoff.step()).toBe('committed')
                expect(await dump(sql)).toEqual(expected())
                expect(state.handoff.begins).toBe(1)
                expect(state.handoff.commits).toBe(1)
                expect(await isFrozen(sql)).toBe(false)
            })
        },
        30_000,
    )
}

linuxDatabaseTest(
    'A crash after the import but before the commit resumes with the same rows and no new read',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, core, state } = harness
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            core.failOperation('commitLegacyHandoff', { status: 500 })
            await expect(handoff.step()).rejects.toThrow()
            // The import is durable and the platform has not been told: still frozen.
            expect(await dump(sql)).toEqual(expected())
            expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'imported' })
            expect(await isFrozen(sql)).toBe(true)
            expect(state.handoff.owner).toBe('exported')
            const reads = state.handoff.partReads.length

            // A new process takes it from there: it commits the same digest and reads nothing.
            const restarted = newHandoff(harness)
            await restarted.handoff.prepare()
            expect(await isFrozen(sql)).toBe(true)
            expect(await restarted.handoff.step()).toBe('committed')
            expect(state.handoff.partReads.length).toBe(reads)
            expect(await dump(sql)).toEqual(expected())
            expect(state.handoff.commits).toBe(1)
            expect(await isFrozen(sql)).toBe(false)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A crash after the platform committed but before the record is written commits nothing twice',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            // The response of the commit never arrives, as when the process dies right after it.
            const lossy: PlatformPorts = {
                ...harness.ports,
                async commitHandoff(digest, signal) {
                    await harness.ports.commitHandoff(digest, signal)
                    throw new Error('The process died')
                },
            }
            const first = newHandoff(harness, lossy)
            await first.handoff.prepare()
            await expect(first.handoff.step()).rejects.toThrow('The process died')
            expect(state.handoff.owner).toBe('committed')
            expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'imported' })
            expect(await isFrozen(sql)).toBe(true)

            const restarted = newHandoff(harness)
            await restarted.handoff.prepare()
            expect(await restarted.handoff.step()).toBe('committed')
            expect(await dump(sql)).toEqual(expected())
            expect(state.handoff.commits).toBe(1)
            expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'committed' })
            expect(await isFrozen(sql)).toBe(false)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A crash between the committed record and the thaw is repaired when the app starts',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql } = harness
            const first = newHandoff(harness)
            await first.handoff.prepare()
            expect(await first.handoff.step()).toBe('committed')
            // The flag is back, as if the process died before it was cleared.
            await sql`INSERT INTO app.app_state (key, value) VALUES ('engine.frozen', 'true'::jsonb)`
            expect(await isFrozen(sql)).toBe(true)
            const restarted = newHandoff(harness)
            await restarted.handoff.prepare()
            expect(await isFrozen(sql)).toBe(false)
            expect(await dump(sql)).toEqual(expected())
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A retry that finds the commit already recorded starts the work as well',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql } = harness
            const first = newHandoff(harness)
            await first.handoff.prepare()
            expect(await first.handoff.step()).toBe('committed')
            // The thaw failed after the record was written: the flag is still set on the retry.
            await sql`INSERT INTO app.app_state (key, value) VALUES ('engine.frozen', 'true'::jsonb)`
            let activated = 0
            const retry = createHandoff({
                sql,
                ports: harness.ports,
                delays: quick,
                onCommitted: () => (activated += 1),
            })
            expect(await retry.step()).toBe('committed')
            expect(activated).toBe(1)
            expect(await isFrozen(sql)).toBe(false)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A replaced export discards the earlier import and imports the new one, never both',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, core, state } = harness
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            core.failOperation('commitLegacyHandoff', { status: 500 })
            await expect(handoff.step()).rejects.toThrow()
            expect(await counts(sql)).toEqual([3, 8, 3])
            const oldDigest = state.handoff.digest

            // The platform got the domain back and exported the changed built-in state again.
            core.abortHandoff()
            replaceHandoffExport(state, { rows: { policies: [exportRows().policies![0]!] } })
            expect(state.handoff.digest).not.toBe(oldDigest)
            expect(await handoff.step()).toBe('committed')
            expect(await counts(sql)).toEqual([1, 0, 0])
            expect(await outbox(sql)).toEqual([])
            expect(await readHandoffRecord(sql)).toMatchObject({
                phase: 'committed',
                digest: state.handoff.digest,
            })
        })
    },
    30_000,
)

/**
 * Exports the format or the database refuses, each with where it breaks and the reason the app
 * gives the platform. Every domain is a canary: the abort detail must never carry a value.
 */
function brokenExports() {
    const withParts = (change: (parts: Record<string, any>[]) => void) => {
        const parts = buildMonitoringExport(exportRows(), 3) as Record<string, any>[]
        for (const part of parts) {
            if (part.kind !== 'policies') continue
            for (const row of part.rows) row[2] = 'canary-secret.example.net'
        }
        change(parts)
        return parts
    }
    const kindParts = (parts: Record<string, any>[], kind: string) =>
        parts.filter((part) => part.kind === kind)
    return {
        'an end part that counts another number of rows': {
            reason: 'invalidExport',
            parts: withParts((parts) => {
                parts.at(-1)!.counts.observations += 1
            }),
        },
        'a column the database refuses after all rows were stored': {
            reason: 'invalidExport',
            parts: withParts((parts) => {
                const last = kindParts(parts, 'incidents').at(-1)!
                last.rows[0][6] = 'expected_status'
            }),
        },
        'an observation of a policy that is not in the export': {
            reason: 'invalidExport',
            parts: withParts((parts) => {
                kindParts(parts, 'observations')[0]!.rows[0][1] =
                    '01900000-0000-7000-8000-00000000dead'
            }),
        },
        'a second open outage of one policy': {
            reason: 'invalidExport',
            parts: withParts((parts) => {
                const incidents = kindParts(parts, 'incidents').at(-1)!
                const copy = [...incidents.rows.find((row: unknown[]) => row[8] === null)]
                copy[0] = '01900000-0000-7000-8000-0000000000b9'
                incidents.rows.push(copy)
                parts.at(-1)!.counts.incidents += 1
            }),
        },
        'a manifest of another version': {
            reason: 'unsupportedFormat',
            parts: withParts((parts) => {
                parts[0]!.version = 2
            }),
        },
        'a manifest of another format': {
            reason: 'unsupportedFormat',
            parts: withParts((parts) => {
                parts[0]!.format = 'rentnerproxy.dns'
            }),
        },
        'manifest columns this app does not know': {
            reason: 'unsupportedFormat',
            parts: withParts((parts) => {
                parts[0]!.columns.policies = [...parts[0]!.columns.policies, 'extra']
            }),
        },
        'no end part': {
            reason: 'invalidExport',
            parts: withParts((parts) => {
                parts.pop()
            }),
        },
    }
}

/** The platform's limits on an abort detail, plus: no value of the export in it. */
function expectCleanDetail(detail: string | undefined) {
    expect(detail).toBeString()
    expect(detail).toMatch(/^[\x20-\x7e]{1,500}$/u)
    expect(detail).not.toMatch(/canary|secret|example\.net/iu)
}

for (const [name, { parts, reason }] of Object.entries(brokenExports())) {
    linuxDatabaseTest(
        `An export with ${name} is refused with ${reason}: aborted once, never imported or committed`,
        async () => {
            await withHandoffHarness({ handoff: { parts } }, async (harness) => {
                const { sql, state } = harness
                const { handoff, events } = newHandoff(harness)
                await handoff.prepare()
                expect(await handoff.step()).toBe('refused')
                expect(await counts(sql)).toEqual([0, 0, 0])
                expect(await outbox(sql)).toEqual([])
                const { digest } = state.handoff
                // The platform was told once, with the reason, and took the domain back.
                expect(state.calls.get('abortLegacyHandoff')).toBe(1)
                expect(state.handoff.aborts).toEqual([
                    { digest, reason, detail: expect.any(String) },
                ])
                expectCleanDetail(state.handoff.aborts[0]!.detail)
                expect(state.handoff.owner).toBe('platform')
                expect(state.handoff.refusal?.reason).toBe(reason)
                expect(state.handoff.commits).toBe(0)
                // The refusal is on record, and the engine stays frozen: the platform checks again.
                expect(await readHandoffRecord(sql)).toMatchObject({
                    phase: 'refused',
                    digest,
                    detail: { abort: { reason } },
                })
                expect(await isFrozen(sql)).toBe(true)
                expect(events).toContain('handoff.failed')
                expect(events).toContain('handoff.refused')

                // Looking again inside the pause begins nothing, reads nothing, aborts nothing.
                const reads = state.handoff.partReads.length
                expect(await handoff.step()).toBe('refused')
                expect(state.handoff.begins).toBe(1)
                expect(state.handoff.partReads.length).toBe(reads)
                expect(state.calls.get('abortLegacyHandoff')).toBe(1)

                // After the pause the same export is fenced again, but never read again: it is
                // refused under the same key without a second import.
                const later = newHandoff(harness, harness.ports, { ...quick, refused: 0 })
                await later.handoff.prepare()
                expect(await later.handoff.step()).toBe('refused')
                expect(state.handoff.begins).toBe(2)
                expect(state.handoff.partReads.length).toBe(reads)
                expect(state.handoff.aborts).toHaveLength(2)
                expect(state.handoff.aborts[1]).toEqual(state.handoff.aborts[0]!)
                const keys = state.keysSeen
                    .filter(({ operation }) => operation === 'abortLegacyHandoff')
                    .map(({ key }) => key)
                expect(keys).toEqual([abortKey(digest), abortKey(digest)])
                expect(await counts(sql)).toEqual([0, 0, 0])
                expect(await isFrozen(sql)).toBe(true)
                expect(state.handoff.owner).toBe('platform')

                // Another export of the built-in state, with another digest, is imported.
                replaceHandoffExport(state, { parts: exportParts() })
                expect(state.handoff.digest).not.toBe(digest)
                expect(await later.handoff.step()).toBe('committed')
                expect(await dump(sql)).toEqual(expected())
                expect(await isFrozen(sql)).toBe(false)
                expect(await readHandoffRecord(sql)).toMatchObject({
                    phase: 'committed',
                    digest: state.handoff.digest,
                })
                expect(state.handoff.refusal).toBeNull()
            })
        },
        30_000,
    )
}

linuxDatabaseTest(
    'An abort that fails is repeated under the same key, from the record, after a restart',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, core, state } = harness
                const first = newHandoff(harness)
                await first.handoff.prepare()
                core.failOperation('abortLegacyHandoff', { status: 500 })
                await expect(first.handoff.step()).rejects.toThrow()
                // The refusal is on record and still to be told; the platform holds the export.
                const { digest } = state.handoff
                expect(await readHandoffRecord(sql)).toMatchObject({
                    phase: 'failed',
                    digest,
                    detail: { abort: { reason: 'invalidExport' } },
                })
                expect(state.handoff.owner).toBe('exported')
                expect(state.handoff.aborts).toEqual([])
                expect(await isFrozen(sql)).toBe(true)
                const reads = state.handoff.partReads.length

                // A new process reads the record, not the export, and aborts under the same key.
                const restarted = newHandoff(harness)
                await restarted.handoff.prepare()
                expect(await restarted.handoff.step()).toBe('refused')
                expect(state.handoff.partReads.length).toBe(reads)
                expect(state.handoff.aborts).toHaveLength(1)
                expect(state.handoff.owner).toBe('platform')
                const keys = state.keysSeen
                    .filter(({ operation }) => operation === 'abortLegacyHandoff')
                    .map(({ key }) => key)
                expect(keys).toEqual([abortKey(digest), abortKey(digest)])
                expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'refused', digest })
                expect(await isFrozen(sql)).toBe(true)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'A lost answer to the abort is not aborted again: the platform already has the domain back',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, state } = harness
                const lossy: PlatformPorts = {
                    ...harness.ports,
                    async abortHandoff(digest, reason, detail, signal) {
                        await harness.ports.abortHandoff(digest, reason, detail, signal)
                        throw new Error('The answer never arrived')
                    },
                }
                const first = newHandoff(harness, lossy)
                await first.handoff.prepare()
                await expect(first.handoff.step()).rejects.toThrow('never arrived')
                expect(state.handoff.owner).toBe('platform')
                expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'failed' })

                const restarted = newHandoff(harness)
                await restarted.handoff.prepare()
                expect(await restarted.handoff.step()).toBe('refused')
                // The platform's own refusal confirmed it: no second abort, no new export.
                expect(state.calls.get('abortLegacyHandoff')).toBe(1)
                expect(state.handoff.begins).toBe(1)
                expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'refused' })
                expect(await isFrozen(sql)).toBe(true)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'The refusal stands across restarts: the same export is not looked at again within the pause',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, state } = harness
                const first = newHandoff(harness)
                await first.handoff.prepare()
                expect(await first.handoff.step()).toBe('refused')
                for (let restart = 0; restart < 3; restart += 1) {
                    const next = newHandoff(harness)
                    // oxlint-disable-next-line no-await-in-loop -- One restart after the other.
                    await next.handoff.prepare()
                    // oxlint-disable-next-line no-await-in-loop -- One restart after the other.
                    expect(await next.handoff.step()).toBe('refused')
                }
                expect(state.handoff.begins).toBe(1)
                expect(state.calls.get('abortLegacyHandoff')).toBe(1)
                expect(await isFrozen(sql)).toBe(true)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'The loop refuses an invalid export once and then waits instead of looping',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, state } = harness
                const { handoff } = newHandoff(harness)
                await handoff.prepare()
                handoff.start()
                try {
                    const deadline = Date.now() + 10_000
                    while (state.handoff.aborts.length === 0 && Date.now() < deadline) {
                        // oxlint-disable-next-line no-await-in-loop -- Poll until the abort.
                        await Bun.sleep(10)
                    }
                    await Bun.sleep(400)
                    expect(state.handoff.aborts).toHaveLength(1)
                    expect(state.handoff.begins).toBe(1)
                    expect(state.calls.get('getLegacyHandoff') ?? 0).toBeLessThanOrEqual(2)
                    expect(await isFrozen(sql)).toBe(true)
                } finally {
                    await handoff.stop()
                }
            },
        )
    },
    30_000,
)

/** The platform changes under the abort: what the app does with each answer. */
linuxDatabaseTest(
    'A handoff the platform already committed is never undone: the app stays frozen',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, core, state } = harness
                const { handoff } = newHandoff(harness)
                await handoff.prepare()
                core.failOperation('abortLegacyHandoff', {
                    status: 409,
                    code: 'handoffCommitted',
                })
                // Nothing was imported, so the committed state cannot be run: no thaw.
                expect(await handoff.step()).toBe('failed')
                expect(await readHandoffRecord(sql)).toMatchObject({
                    phase: 'failed',
                    detail: { reason: 'committedWithoutImport' },
                })
                expect(await isFrozen(sql)).toBe(true)
                expect(state.calls.get('abortLegacyHandoff')).toBe(1)
                // The failure is final: another look aborts nothing.
                state.handoff.owner = 'committed'
                expect(await handoff.step()).toBe('failed')
                expect(state.calls.get('abortLegacyHandoff')).toBe(1)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'A handoff committed with this very export is finished locally when the abort learns of it',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            // Another process of the installation imported and committed this digest after this
            // one began to refuse it, so the platform answers handoffCommitted.
            const racing: PlatformPorts = {
                ...harness.ports,
                async abortHandoff(digest, reason, detail, signal) {
                    await harness.ports.commitHandoff(digest, signal)
                    await sql.begin(async (transaction) => {
                        await writeHandoffRecord(transaction, {
                            phase: 'imported',
                            digest,
                            detail: { policies: 0 },
                        })
                    })
                    await harness.ports.abortHandoff(digest, reason, detail, signal)
                },
            }
            // The import of this app fails on a pre-existing row, so that it refuses the export.
            await createHostStore(sql).upsertHosts(
                [
                    {
                        hostId: 'host-local',
                        hostname: 'local.example.net',
                        enabled: true,
                        domains: ['local.example.net'],
                        revision: 'r1',
                        probeRevision: 'a'.repeat(64),
                    },
                ],
                new Date(),
            )
            await createPolicyStore(sql).savePolicy({
                hostId: 'host-local',
                expectedVersion: null,
                settings: withDefaults({ domain: 'local.example.net', enabled: true }),
            })
            const { handoff } = newHandoff(harness, racing)
            await handoff.prepare()
            expect(await handoff.step()).toBe('committed')
            expect(state.handoff.owner).toBe('committed')
            expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'committed' })
            expect(await isFrozen(sql)).toBe(false)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'An import of another export that the platform committed is finished, not discarded, when the abort learns of it',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, state } = harness
                const racing: PlatformPorts = {
                    ...harness.ports,
                    async abortHandoff(digest, reason, detail, signal) {
                        replaceHandoffExport(state, { parts: exportParts() })
                        const dying: PlatformPorts = {
                            ...harness.ports,
                            async commitHandoff(committed, aborted) {
                                await harness.ports.commitHandoff(committed, aborted)
                                throw new Error('The process died')
                            },
                        }
                        const other = newHandoff(harness, dying)
                        await expect(other.handoff.step()).rejects.toThrow('The process died')
                        expect(await readHandoffRecord(sql)).toMatchObject({ phase: 'imported' })
                        await harness.ports.abortHandoff(digest, reason, detail, signal)
                    },
                }
                const { handoff } = newHandoff(harness, racing)
                await handoff.prepare()
                expect(await handoff.step()).toBe('committed')
                // B's rows survive and the commit is finished locally.
                expect(await dump(sql)).toEqual(expected())
                expect(await readHandoffRecord(sql)).toMatchObject({
                    phase: 'committed',
                    digest: state.handoff.digest,
                })
                expect(await isFrozen(sql)).toBe(false)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'An import is kept, frozen and untouched when the platform committed neither the refused nor the imported digest',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, state } = harness
                const racing: PlatformPorts = {
                    ...harness.ports,
                    async abortHandoff(digest, reason, detail, signal) {
                        replaceHandoffExport(state, { parts: exportParts() })
                        const dying: PlatformPorts = {
                            ...harness.ports,
                            async commitHandoff(committed, aborted) {
                                await harness.ports.commitHandoff(committed, aborted)
                                throw new Error('The process died')
                            },
                        }
                        const other = newHandoff(harness, dying)
                        await expect(other.handoff.step()).rejects.toThrow('The process died')
                        // The platform now reports a committed export that is neither A nor B.
                        state.handoff.digest = '9'.repeat(64)
                        await harness.ports.abortHandoff(digest, reason, detail, signal)
                    },
                }
                const { handoff } = newHandoff(harness, racing)
                await handoff.prepare()
                const imported = (await readHandoffRecord(sql))?.digest
                expect(await handoff.step()).toBe('failed')
                expect(await dump(sql)).toEqual(expected())
                const record = await readHandoffRecord(sql)
                expect(record).toMatchObject({ phase: 'imported' })
                expect(record?.digest).not.toBe(imported)
                expect(await isFrozen(sql)).toBe(true)
                // Another look changes nothing either.
                expect(await handoff.step()).toBe('failed')
                expect(await dump(sql)).toEqual(expected())
                expect(await isFrozen(sql)).toBe(true)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'An export that was replaced while it is refused is looked at again and imported',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: brokenExports()['no end part'].parts } },
            async (harness) => {
                const { sql, state } = harness
                // The platform fixed another export before the abort arrives: another digest.
                const replaced: PlatformPorts = {
                    ...harness.ports,
                    async abortHandoff(digest, reason, detail, signal) {
                        const brokenDigest = state.handoff.digest
                        replaceHandoffExport(state, { parts: exportParts() })
                        expect(state.handoff.digest).not.toBe(brokenDigest)
                        await harness.ports.abortHandoff(digest, reason, detail, signal)
                    },
                }
                const { handoff } = newHandoff(harness, replaced)
                await handoff.prepare()
                // The abort answers conflict, the app inspects again and imports the new export.
                expect(await handoff.step()).toBe('committed')
                expect(await dump(sql)).toEqual(expected())
                expect(state.handoff.aborts).toEqual([])
                expect(state.handoff.commits).toBe(1)
                expect(await isFrozen(sql)).toBe(false)
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'An export that cannot be stored is refused with importFailed, and the local rows stay',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            await createHostStore(sql).upsertHosts(
                [
                    {
                        hostId: 'host-local',
                        hostname: 'local.example.net',
                        enabled: true,
                        domains: ['local.example.net'],
                        revision: 'r1',
                        probeRevision: 'a'.repeat(64),
                    },
                ],
                new Date(),
            )
            await createPolicyStore(sql).savePolicy({
                hostId: 'host-local',
                expectedVersion: null,
                settings: withDefaults({ domain: 'local.example.net', enabled: true }),
            })
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            expect(await handoff.step()).toBe('refused')
            expect(await counts(sql)).toEqual([1, 0, 0])
            expect(state.handoff.commits).toBe(0)
            expect(state.handoff.aborts).toEqual([
                {
                    digest: state.handoff.digest,
                    reason: 'importFailed',
                    detail: expect.any(String),
                },
            ])
            expectCleanDetail(state.handoff.aborts[0]!.detail)
            // Again, also from the refused record: still no deletion.
            expect(await handoff.step()).toBe('refused')
            expect(await counts(sql)).toEqual([1, 0, 0])
            // The platform checks hosts again, so the app's own due policy is not claimed.
            await sql`UPDATE app.host_check_policies SET next_check_at = now() - interval '1 second'`
            expect(await createCheckStore(sql).claimDue(10)).toEqual([])
            expect(await isFrozen(sql)).toBe(true)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A platform without a source for monitoring is not asked to begin, and the engine stays frozen',
    async () => {
        await withHandoffHarness({ handoff: { offered: false } }, async (harness) => {
            const { sql, state } = harness
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            expect(await handoff.step()).toBe('waiting')
            expect(await handoff.step()).toBe('waiting')
            // The status said so: begin is not probed for a 404.
            expect(state.calls.get('beginLegacyHandoff')).toBeUndefined()
            expect(state.calls.get('getLegacyHandoff')).toBe(2)
            expect(await isFrozen(sql)).toBe(true)
            expect(await readHandoffRecord(sql)).toBeNull()
            expect(state.handoff.owner).toBe('platform')

            // Once the platform offers a source, the app takes over.
            state.handoff.offered = true
            expect(await handoff.step()).toBe('committed')
            expect(state.handoff.begins).toBe(1)
            expect(await isFrozen(sql)).toBe(false)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A fresh installation imports the empty export, commits and thaws the engine',
    async () => {
        await withHandoffHarness({ handoff: {} }, async (harness) => {
            const { sql, state } = harness
            // No policies: the platform's export is the manifest and the end part.
            expect(state.handoff.parts).toHaveLength(2)
            const onCommitted = mock(() => undefined)
            const handoff = createHandoff({
                sql,
                ports: harness.ports,
                delays: quick,
                onCommitted,
            })
            await handoff.prepare()
            expect(await isFrozen(sql)).toBe(true)
            expect(await handoff.step()).toBe('committed')
            expect(state.handoff.partReads).toEqual([0, 1])
            expect(state.handoff.commits).toBe(1)
            expect(state.handoff.aborts).toEqual([])
            expect(await counts(sql)).toEqual([0, 0, 0])
            expect(await readHandoffRecord(sql)).toMatchObject({
                phase: 'committed',
                detail: { policies: 0, observations: 0, incidents: 0 },
            })
            expect(await isFrozen(sql)).toBe(false)
            expect(onCommitted).toHaveBeenCalledTimes(1)
            // The app's own policies can be saved now.
            await createHostStore(sql).upsertHosts(
                [
                    {
                        hostId: 'host-new',
                        hostname: 'new.example.net',
                        enabled: true,
                        domains: ['new.example.net'],
                        revision: 'r1',
                        probeRevision: 'a'.repeat(64),
                    },
                ],
                new Date(),
            )
            const saved = await createPolicyStore(sql).savePolicy({
                hostId: 'host-new',
                expectedVersion: null,
                settings: withDefaults({ domain: 'new.example.net', enabled: true }),
            })
            expect(saved.kind).toBe('saved')
        })
    },
    30_000,
)

linuxDatabaseTest(
    'Ownership the platform gave without an import of this app is not run on empty tables',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            state.handoff.owner = 'committed'
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            expect(await handoff.step()).toBe('failed')
            expect(await readHandoffRecord(sql)).toMatchObject({
                phase: 'failed',
                detail: { reason: 'committedWithoutImport' },
            })
            expect(await isFrozen(sql)).toBe(true)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'The engine stays frozen while the export is imported and runs after the commit',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            const hosts = createHostStore(sql)
            const checks = createCheckStore(sql)
            const policies = createPolicyStore(sql)
            const gate = Promise.withResolvers<void>()
            const reached = Promise.withResolvers<void>()
            // Hold the import in the middle of the parts.
            const slow: PlatformPorts = {
                ...harness.ports,
                async readHandoffPart(digest, sequence, signal) {
                    if (sequence === 3) {
                        reached.resolve()
                        await gate.promise
                    }
                    return harness.ports.readHandoffPart(digest, sequence, signal)
                },
            }
            const { handoff } = newHandoff(harness, slow)
            await handoff.prepare()
            const importing = handoff.step()
            await reached.promise

            // Mid-import: nothing is claimed, saved or recorded, and the stored rows are invisible.
            await hosts.upsertHosts(
                [
                    {
                        hostId: 'host-app',
                        hostname: 'app.example.net',
                        enabled: true,
                        domains: ['app.example.net'],
                        revision: 'r1',
                        probeRevision: 'a'.repeat(64),
                    },
                ],
                new Date(),
            )
            expect(await checks.claimDue(10)).toEqual([])
            expect(
                await policies.savePolicy({
                    hostId: 'host-app',
                    expectedVersion: null,
                    settings: withDefaults({ domain: 'app.example.net', enabled: true }),
                }),
            ).toEqual({ kind: 'frozen' })
            expect(await counts(sql)).toEqual([0, 0, 0])
            expect(await isFrozen(sql)).toBe(true)

            gate.resolve()
            expect(await importing).toBe('committed')
            expect(state.handoff.commits).toBe(1)
            // After the commit the imported policy of the listed host is due and is claimed.
            expect(await isFrozen(sql)).toBe(false)
            await sql`UPDATE app.host_check_policies SET next_check_at = now() - interval '1 second'`
            const claimed = await checks.claimDue(10)
            expect(claimed.map((claim) => claim.hostId)).toEqual(['host-app'])
            // Imported policies carry no probe revision: the claim takes the one of the listing.
            expect(claimed[0]?.probeRevision).toBe('a'.repeat(64))
        })
    },
    30_000,
)
