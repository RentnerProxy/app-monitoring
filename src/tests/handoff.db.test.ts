import { expect, test } from 'bun:test'

import type { SQL } from 'bun'

import { buildMonitoringExport } from '../../scripts/dev/monitoring-export.ts'
import { replaceHandoffExport } from '../../scripts/dev/platform-state.ts'
import { createCheckStore } from '../server/monitoring/checks.ts'
import { createHandoff } from '../server/monitoring/handoff.ts'
import { readHandoffRecord } from '../server/monitoring/handoff-store.ts'
import { createHostStore } from '../server/monitoring/hosts.ts'
import { createPolicyStore } from '../server/monitoring/policies.ts'
import type { PlatformPorts } from '../server/monitoring/platform.ts'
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
const quick = { transient: 5, transientMax: 20, unavailable: 20, failed: 50 }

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

function newHandoff(harness: HandoffHarness, ports: PlatformPorts = harness.ports) {
    const events: string[] = []
    const handoff = createHandoff({
        sql: harness.sql,
        ports,
        delays: quick,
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

/** Exports the format or the database refuses, each with where it breaks. */
function brokenExports() {
    const withParts = (change: (parts: Record<string, any>[]) => void) => {
        const parts = buildMonitoringExport(exportRows(), 3) as Record<string, any>[]
        change(parts)
        return parts
    }
    const kindParts = (parts: Record<string, any>[], kind: string) =>
        parts.filter((part) => part.kind === kind)
    return {
        'an end part that counts another number of rows': withParts((parts) => {
            parts.at(-1)!.counts.observations += 1
        }),
        'a column the database refuses after all rows were stored': withParts((parts) => {
            const last = kindParts(parts, 'incidents').at(-1)!
            last.rows[0][6] = 'expected_status'
        }),
        'an observation of a policy that is not in the export': withParts((parts) => {
            kindParts(parts, 'observations')[0]!.rows[0][1] = '01900000-0000-7000-8000-00000000dead'
        }),
        'a second open outage of one policy': withParts((parts) => {
            const incidents = kindParts(parts, 'incidents').at(-1)!
            const copy = [...incidents.rows.find((row: unknown[]) => row[8] === null)]
            copy[0] = '01900000-0000-7000-8000-0000000000b9'
            incidents.rows.push(copy)
            parts.at(-1)!.counts.incidents += 1
        }),
        'a manifest of another version': withParts((parts) => {
            parts[0]!.version = 2
        }),
        'no end part': withParts((parts) => {
            parts.pop()
        }),
    }
}

for (const [name, parts] of Object.entries(brokenExports())) {
    linuxDatabaseTest(
        `An export with ${name} is not imported, not committed and leaves no row`,
        async () => {
            await withHandoffHarness({ handoff: { parts } }, async (harness) => {
                const { sql, state } = harness
                const { handoff, events } = newHandoff(harness)
                await handoff.prepare()
                expect(await handoff.step()).toBe('failed')
                expect(await counts(sql)).toEqual([0, 0, 0])
                expect(await outbox(sql)).toEqual([])
                expect(await readHandoffRecord(sql)).toMatchObject({
                    phase: 'failed',
                    digest: state.handoff.digest,
                })
                // The platform is never asked to retire built-in monitoring, and the app idles.
                expect(state.handoff.commits).toBe(0)
                expect(state.handoff.owner).toBe('exported')
                expect(await isFrozen(sql)).toBe(true)
                expect(events).toContain('handoff.failed')

                // The same export fails the same way without reading a part again.
                const reads = state.handoff.partReads.length
                expect(await handoff.step()).toBe('failed')
                expect(state.handoff.partReads.length).toBe(reads)

                // Once the platform returns the domain and exports valid state, the app takes it.
                state.handoff.owner = 'platform'
                replaceHandoffExport(state, { parts: exportParts() })
                expect(await handoff.step()).toBe('committed')
                expect(await dump(sql)).toEqual(expected())
                expect(await isFrozen(sql)).toBe(false)
            })
        },
        30_000,
    )
}

linuxDatabaseTest(
    'Rows the app already holds are never replaced or deleted by an import',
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
            expect(await handoff.step()).toBe('failed')
            expect(await counts(sql)).toEqual([1, 0, 0])
            expect(state.handoff.commits).toBe(0)
            // Again, also from the failed record: still no deletion.
            expect(await handoff.step()).toBe('failed')
            expect(await counts(sql)).toEqual([1, 0, 0])
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A platform that does not offer the export yet keeps the engine frozen and the app waiting',
    async () => {
        await withHandoffHarness({ handoff: { offered: false } }, async (harness) => {
            const { sql, state } = harness
            const { handoff } = newHandoff(harness)
            await handoff.prepare()
            await expect(handoff.step()).rejects.toMatchObject({
                problem: { status: 404 },
            })
            expect(await isFrozen(sql)).toBe(true)
            expect(await readHandoffRecord(sql)).toBeNull()
            expect(state.handoff.owner).toBe('platform')

            state.handoff.offered = true
            expect(await handoff.step()).toBe('committed')
            expect(await isFrozen(sql)).toBe(false)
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
