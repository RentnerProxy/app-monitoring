import { expect, test } from 'bun:test'

import type { SQL } from 'bun'

import type { Outcome } from '../lib/monitoring/types.ts'
import { withDefaults } from '../lib/monitoring/settings.ts'
import { createCheckStore } from '../server/monitoring/checks.ts'
import { createHandoff } from '../server/monitoring/handoff.ts'
import { createHostStore } from '../server/monitoring/hosts.ts'
import {
    createIncidentPublisher,
    createOutboxStore,
    idempotencyKey,
    openChange,
    publisherLimits,
} from '../server/monitoring/incidents.ts'
import { createPolicyStore } from '../server/monitoring/policies.ts'
import type { PlatformPorts } from '../server/monitoring/platform.ts'
import type { ListedHost } from '../server/monitoring/types.ts'
import { adminUrl } from './support/database.ts'
import {
    exportParts,
    ids,
    platformHosts,
    withHandoffHarness,
    type HandoffHarness,
} from './support/handoff.ts'

const linuxDatabaseTest = test.skipIf(process.platform !== 'linux' || !adminUrl)
const revision = 'a'.repeat(64)
const healthy: Outcome = {
    status: 'healthy',
    code: 'expected_status',
    durationMs: 20,
    httpStatus: 200,
}
const unhealthy: Outcome = {
    status: 'unhealthy',
    code: 'upstream_unreachable',
    durationMs: 5,
    httpStatus: null,
}

function listed(hostId: string): ListedHost {
    return {
        hostId,
        hostname: `${hostId.slice(5)}.example.net`,
        enabled: true,
        domains: [`${hostId.slice(5)}.example.net`],
        revision: 'r1',
        probeRevision: revision,
    }
}

/** List the hosts of the stub in the app's cache, as the scheduler's first pass does. */
async function listHosts(sql: SQL, hostIds = ['host-app', 'host-down', 'host-slow']) {
    await createHostStore(sql).upsertHosts(hostIds.map(listed), new Date())
}

/** The listing no longer contains the host the exported outage belongs to. */
async function dropGoneHost(sql: SQL) {
    const hosts = createHostStore(sql)
    await hosts.upsertHosts([listed('host-gone')], new Date(Date.now() - 60_000))
    await hosts.upsertHosts(['host-app', 'host-down', 'host-slow'].map(listed), new Date())
    await hosts.markMissing(new Date(Date.now() - 1_000))
}

/** One check of every policy that is due, recorded with the outcome. */
async function check(sql: SQL, outcome: Outcome, count = 1) {
    const checks = createCheckStore(sql)
    for (let index = 0; index < count; index += 1) {
        await sql`UPDATE app.host_check_policies SET next_check_at = clock_timestamp() - interval '1 second'`
        const claims = await checks.claimDue(10)
        for (const claim of claims)
            expect(await checks.complete(claim, outcome, revision)).toBe(true)
    }
}

async function seedPolicy(sql: SQL, hostId: string, settings = {}) {
    const result = await createPolicyStore(sql).savePolicy({
        hostId,
        expectedVersion: null,
        settings: withDefaults({
            domain: `${hostId.slice(5)}.example.net`,
            enabled: true,
            failureThreshold: 2,
            recoveryThreshold: 2,
            ...settings,
        }),
    })
    if (result.kind !== 'saved') throw new Error('The policy was not saved')
    return result.policy
}

const fast = { ...publisherLimits, retryMinMs: 1, retryMaxMs: 5, hostPendingMs: 1 }

/** A publisher that sends what is due, in one pass at a time. Each call is a fresh process. */
function publisher(harness: HandoffHarness, ports: PlatformPorts = harness.ports, limits = {}) {
    const logged: string[] = []
    const instance = createIncidentPublisher({
        store: createOutboxStore(harness.sql),
        ports,
        random: () => 1,
        limits: { ...fast, ...limits },
        log: (event) => logged.push(event),
    })
    return { instance, logged }
}

async function commit(harness: HandoffHarness) {
    const handoff = createHandoff({ sql: harness.sql, ports: harness.ports })
    await handoff.prepare()
    expect(await handoff.step()).toBe('committed')
}

async function entries(sql: SQL) {
    const rows = await sql`
        SELECT incident_id, continuation, desired, delivered, blocked, attempts
        FROM app.incident_outbox ORDER BY created_at, incident_id`
    return rows as {
        incident_id: string
        continuation: boolean
        desired: string
        delivered: string | null
        blocked: string | null
        attempts: number
    }[]
}

/** The state of each entry, oldest first. */
const states = (rows: Awaited<ReturnType<typeof entries>>) =>
    rows.map(({ desired, delivered, blocked }) => [desired, delivered, blocked])

const events = (harness: HandoffHarness) =>
    harness.state.events.map(({ event, key }) => [event, key])
const setIncidentCalls = (harness: HandoffHarness) => harness.state.calls.get('setIncident') ?? 0

linuxDatabaseTest(
    'The outbox follows every outage: opened with it, resolved when it ends or is deleted',
    async () => {
        await withHandoffHarness({}, async ({ sql }) => {
            await listHosts(sql)
            const first = await seedPolicy(sql, 'host-app')
            const second = await seedPolicy(sql, 'host-down')
            await check(sql, unhealthy, 2)
            const open = await entries(sql)
            expect(
                open.map(({ desired, delivered, continuation }) => [
                    desired,
                    delivered,
                    continuation,
                ]),
            ).toEqual([
                ['open', null, false],
                ['open', null, false],
            ])
            const [incident] = await sql`
                SELECT id FROM app.host_check_incidents WHERE policy_id = ${first.id}::uuid`
            // A recovered outage is resolved...
            await check(sql, healthy, 2)
            const resolved = await entries(sql)
            expect(resolved.map(({ desired }) => desired)).toEqual(['resolved', 'resolved'])
            expect(resolved.map(({ incident_id }) => incident_id)).toContain(incident?.id)
            // ...and one that goes away with its policy is resolved as well.
            await check(sql, unhealthy, 2)
            await sql`DELETE FROM app.host_check_policies WHERE id = ${second.id}::uuid`
            const afterDelete = await entries(sql)
            expect(afterDelete.filter(({ desired }) => desired === 'open')).toHaveLength(1)
            expect(afterDelete.filter(({ desired }) => desired === 'resolved')).toHaveLength(3)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A continued outage is asserted once under its exported ID, recovered after the threshold, never again',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            await commit(harness)
            await listHosts(sql)
            // Only the one open outage is owed, and nothing is sent before the pass.
            expect((await entries(sql)).map(({ incident_id }) => incident_id)).toEqual([
                ids.openOutage,
            ])
            expect(setIncidentCalls(harness)).toBe(0)

            const first = publisher(harness)
            await first.instance.pass()
            // One SetIncident, under the exported ID, for its host: the platform took it over.
            expect(setIncidentCalls(harness)).toBe(1)
            expect(events(harness)).toEqual([['continued', ids.openOutage]])
            expect(state.incidents.get(ids.openOutage)).toMatchObject({
                status: 'open',
                continuation: true,
                resourceId: 'host-down',
                category: 'host-availability',
            })

            // A restart and more passes assert nothing again.
            await first.instance.pass()
            await publisher(harness).instance.pass()
            expect(setIncidentCalls(harness)).toBe(1)

            // The engine's own next observation ends it: one healthy check meets the threshold.
            await check(sql, unhealthy)
            expect(state.incidents.get(ids.openOutage)?.status).toBe('open')
            await publisher(harness).instance.pass()
            expect(events(harness)).toEqual([['continued', ids.openOutage]])
            await check(sql, healthy)
            const [closed] = await sql`
                SELECT closed_reason FROM app.host_check_incidents WHERE id = ${ids.openOutage}::uuid`
            expect(closed?.closed_reason).toBe('recovered')
            await publisher(harness).instance.pass()
            expect(events(harness)).toEqual([
                ['continued', ids.openOutage],
                ['resolved', ids.openOutage],
            ])
            expect(setIncidentCalls(harness)).toBe(2)

            // Restarts after the end send nothing and the entry is settled.
            await publisher(harness).instance.pass()
            await publisher(harness).instance.pass()
            expect(setIncidentCalls(harness)).toBe(2)
            expect(states(await entries(sql))).toEqual([['resolved', 'resolved', null]])
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A continued outage that recovered during the handoff is still continued and then resolved',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql } = harness
            await commit(harness)
            await listHosts(sql)
            // The host answers right after the commit, before the app asserted anything.
            await check(sql, healthy)
            expect((await entries(sql))[0]).toMatchObject({ desired: 'resolved', delivered: null })
            await publisher(harness).instance.pass()
            // The platform hears of the continuation first: only that ends the built-in outage.
            expect(events(harness)).toEqual([
                ['continued', ids.openOutage],
                ['resolved', ids.openOutage],
            ])
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A new outage is announced and resolved once, whatever fails or restarts in between',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql, core, state } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            await check(sql, unhealthy, 2)
            const [outage] = await sql`SELECT id FROM app.host_check_incidents`
            const key = String(outage?.id)

            // The platform fails twice, the entry is retried later with the same key.
            core.failOperation('setIncident', { status: 500, times: 2 })
            const first = publisher(harness)
            await first.instance.pass()
            await Bun.sleep(10)
            await first.instance.pass()
            expect(states(await entries(sql))).toEqual([['open', null, null]])
            expect((await entries(sql))[0]?.attempts).toBe(2)
            expect(events(harness)).toEqual([])
            await Bun.sleep(10)
            await first.instance.pass()
            expect(events(harness)).toEqual([['opened', key]])

            // The response of the platform is lost after it applied the change: the client repeats
            // the request under the same key and the platform notifies nobody twice.
            core.dropNextResponse()
            await check(sql, healthy, 2)
            await publisher(harness).instance.pass()
            expect(events(harness)).toEqual([
                ['opened', key],
                ['resolved', key],
            ])

            // The process dies after the platform accepted a state and before it was recorded:
            // the restart sends it again, under the same key, and nothing repeats.
            await seedPolicy(sql, 'host-down')
            await check(sql, unhealthy, 2)
            // Both hosts are down now: two outages are owed and the platform knows neither.
            const dying: PlatformPorts = {
                ...harness.ports,
                async setIncident(incidentKey, idempotency, change, signal) {
                    await harness.ports.setIncident(incidentKey, idempotency, change, signal)
                    throw new Error('The process died')
                },
            }
            const opened = () => state.events.filter(({ event }) => event === 'opened')
            const unrecorded = async () =>
                (await entries(sql)).filter(({ delivered }) => delivered === null)
            const died = publisher(harness, dying)
            await died.instance.pass()
            // The platform has both, the app recorded neither.
            expect(opened()).toHaveLength(3)
            expect(await unrecorded()).toHaveLength(2)
            const callsBefore = setIncidentCalls(harness)
            await Bun.sleep(10)
            await publisher(harness).instance.pass()
            expect(setIncidentCalls(harness)).toBeGreaterThan(callsBefore)
            expect(opened()).toHaveLength(3)
            expect(state.events.filter(({ event }) => event === 'resolved')).toHaveLength(1)
            await publisher(harness).instance.pass()
            await publisher(harness).instance.pass()
            expect(opened()).toHaveLength(3)
            expect(await unrecorded()).toHaveLength(0)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'An outage that ended before the platform heard of it is announced, then resolved',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            await check(sql, unhealthy, 2)
            await check(sql, healthy, 2)
            const [outage] = await sql`SELECT id FROM app.host_check_incidents`
            await publisher(harness).instance.pass()
            expect(events(harness)).toEqual([
                ['opened', String(outage?.id)],
                ['resolved', String(outage?.id)],
            ])
            expect(setIncidentCalls(harness)).toBe(2)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'The idempotency key follows the incident and the state, and the open change never varies',
    () => {
        const entry = { hostId: 'host-app', failureCode: 'tls_failed' }
        expect(idempotencyKey(ids.openOutage, 'open')).toBe(`${ids.openOutage}-open`)
        expect(idempotencyKey(ids.openOutage, 'resolved')).toBe(`${ids.openOutage}-resolved`)
        expect(idempotencyKey(ids.openOutage, 'open')).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
        expect(openChange(entry)).toEqual(openChange({ ...entry }))
        // The text carries no link and no host name, whatever the host is called.
        expect(JSON.stringify(openChange({ hostId: 'www-host', failureCode: 'x' }))).not.toMatch(
            /www\.|:\/\//u,
        )
    },
)

linuxDatabaseTest(
    'A continuation keeps its host and category: the conflict is final for the open state, the end still goes out',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, state } = harness
            await commit(harness)
            await listHosts(sql)
            await publisher(harness).instance.pass()
            expect(state.incidents.get(ids.openOutage)?.continuation).toBe(true)

            // Something moves the outage to another host: asserting it again is refused.
            harness.core.setHost({ id: 'host-other', hostname: 'other.example.net' })
            await sql`UPDATE app.incident_outbox SET host_id = 'host-other', asserted_at = now() - interval '1 hour'`
            // The record of the first request is gone, as after the platform's retention.
            state.receipts.delete(`setIncident:${ids.openOutage}-open`)
            const conflicting = publisher(harness, harness.ports, { reassertMs: 1 })
            await conflicting.instance.pass()
            expect(conflicting.logged).toContain('incident.conflict')
            expect(states(await entries(sql))).toEqual([['open', 'open', 'conflict']])
            // No second assertion, and the continuation stays with its first host.
            const calls = setIncidentCalls(harness)
            await conflicting.instance.pass()
            expect(setIncidentCalls(harness)).toBe(calls)
            expect(state.incidents.get(ids.openOutage)).toMatchObject({
                status: 'open',
                resourceId: 'host-down',
            })

            // The end is still sent, so that the built-in outage gets its recovery.
            await check(sql, healthy)
            await publisher(harness).instance.pass()
            expect(state.incidents.get(ids.openOutage)?.status).toBe('resolved')
            expect(events(harness)).toEqual([
                ['continued', ids.openOutage],
                ['resolved', ids.openOutage],
            ])
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A host removed before the continuation is skipped while every other outage is continued',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: exportParts({ goneHost: true }) } },
            async (harness) => {
                const { sql, state } = harness
                await commit(harness)
                await dropGoneHost(sql)
                const run = publisher(harness)
                await run.instance.pass()

                expect(events(harness)).toEqual([['continued', ids.openOutage]])
                expect(state.incidents.has(ids.goneOutage)).toBe(false)
                expect(run.logged).toContain('incident.hostRemoved')
                const gone = () =>
                    entries(sql).then((rows) =>
                        states(rows.filter((row) => row.incident_id === ids.goneOutage)),
                    )
                expect(await gone()).toEqual([['open', null, 'host_unavailable']])
                // Nothing more is sent while the host stays out, but it is looked at again.
                const calls = setIncidentCalls(harness)
                await Bun.sleep(5)
                await run.instance.pass()
                expect(setIncidentCalls(harness)).toBe(calls)
                expect(await gone()).toEqual([['open', null, 'host_unavailable']])
                // An end that comes later has nothing to end at the platform.
                await sql`UPDATE app.host_check_incidents SET closed_reason = 'monitoring_disabled', closed_at = now(), recovery_started_at = NULL WHERE id = ${ids.goneOutage}::uuid`
                await run.instance.pass()
                expect(setIncidentCalls(harness)).toBe(calls)
                expect(state.incidents.has(ids.goneOutage)).toBe(false)
                expect(await gone()).toEqual([['resolved', 'resolved', 'host_unavailable']])
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'An outage whose host was out of the listing is continued once the host is listed again',
    async () => {
        await withHandoffHarness(
            { handoff: { parts: exportParts({ goneHost: true }) } },
            async (harness) => {
                const { sql, core, state } = harness
                await commit(harness)
                await dropGoneHost(sql)
                const run = publisher(harness)
                await run.instance.pass()
                expect(state.incidents.has(ids.goneOutage)).toBe(false)

                // The grant covers the host again, with no change of the outage itself.
                core.setHost({ id: 'host-gone', hostname: 'gone.example.net' })
                await createHostStore(sql).upsertHosts([listed('host-gone')], new Date())
                await Bun.sleep(5)
                await run.instance.pass()
                expect(events(harness)).toEqual([
                    ['continued', ids.openOutage],
                    ['continued', ids.goneOutage],
                ])
                const rows = await entries(sql)
                expect(states(rows.filter((row) => row.incident_id === ids.goneOutage))).toEqual([
                    ['open', 'open', null],
                ])
            },
        )
    },
    30_000,
)

linuxDatabaseTest(
    'A host the grant does not cover yet is tried again, not given up',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, core, state } = harness
            await commit(harness)
            await listHosts(sql)
            // The platform answers 404 for the host while the app's own listing still has it.
            core.unlistHost('host-down')
            const run = publisher(harness)
            await run.instance.pass()
            expect(states(await entries(sql))).toEqual([['open', null, null]])
            expect((await entries(sql))[0]?.attempts).toBe(1)
            core.setHost({ id: 'host-down', hostname: 'down.example.net' })
            await Bun.sleep(5)
            await run.instance.pass()
            expect(events(harness)).toEqual([['continued', ids.openOutage]])
            expect(state.incidents.get(ids.openOutage)?.status).toBe('open')
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A host removed after the continuation ends it at the platform, and nothing more is sent for it',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, core, state } = harness
            await commit(harness)
            await listHosts(sql)
            await publisher(harness).instance.pass()
            core.removeHost('host-down')
            expect(events(harness)).toEqual([
                ['continued', ids.openOutage],
                ['resourceUnavailable', ids.openOutage],
            ])
            // Later the app's policy of the removed host goes away with its outage.
            await sql`DELETE FROM app.host_check_policies WHERE id = ${ids.downPolicy}::uuid`
            await publisher(harness).instance.pass()
            // The resolve of an incident the platform closed itself changes nothing and notifies nobody.
            expect(events(harness)).toEqual([
                ['continued', ids.openOutage],
                ['resourceUnavailable', ids.openOutage],
            ])
            expect(state.incidents.get(ids.openOutage)).toMatchObject({
                status: 'resolved',
                resolution: 'resourceUnavailable',
            })
            expect(states(await entries(sql))).toEqual([['resolved', 'resolved', null]])
        })
    },
    30_000,
)

linuxDatabaseTest(
    'While the platform keeps no incident, an outage that lasts is asserted again and then announced once',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql, core, state } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            await check(sql, unhealthy, 2)
            core.setNotificationsPaused(true)
            const run = publisher(harness, harness.ports, { reassertMs: 1 })
            await run.instance.pass()
            expect(events(harness)).toEqual([])
            // Notifications are on again: the next assertion of the lasting outage announces it.
            core.setNotificationsPaused(false)
            await Bun.sleep(5)
            await run.instance.pass()
            await Bun.sleep(5)
            await run.instance.pass()
            await run.instance.pass()
            expect(state.events.filter(({ event }) => event === 'opened')).toHaveLength(1)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A newer generation stops the publisher and keeps every entry for the next one',
    async () => {
        await withHandoffHarness({ handoff: { parts: exportParts() } }, async (harness) => {
            const { sql, core } = harness
            await commit(harness)
            await listHosts(sql)
            core.supersede()
            const run = publisher(harness)
            await run.instance.pass()
            expect(run.instance.stopped).toBe(true)
            expect(run.logged).toContain('generation.stale')
            expect(states(await entries(sql))).toEqual([['open', null, null]])
        })
    },
    30_000,
)

linuxDatabaseTest(
    'The running publisher sends what the engine owes without being asked',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            const run = publisher(harness, harness.ports, { idleWaitMs: 50 })
            run.instance.start()
            try {
                await check(sql, unhealthy, 2)
                const deadline = Date.now() + 5_000
                while (events(harness).length === 0 && Date.now() < deadline) await Bun.sleep(20)
                expect(events(harness).map(([event]) => event)).toEqual(['opened'])
            } finally {
                await run.instance.stop()
            }
            expect(platformHosts).toHaveLength(3)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'An assertion again that fails waits for its retry deadline like a first delivery',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql, core } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            await check(sql, unhealthy, 2)
            const slow = { reassertMs: 1, retryMinMs: 600_000, retryMaxMs: 600_000 }
            await publisher(harness, harness.ports, slow).instance.pass()
            expect(setIncidentCalls(harness)).toBe(1)

            await Bun.sleep(5)
            core.failOperation('setIncident', { status: 500 })
            const run = publisher(harness, harness.ports, slow)
            await run.instance.pass()
            expect(setIncidentCalls(harness)).toBe(2)
            expect(run.logged).toContain('incident.failed')
            // Due for an assertion again by its age, but not before the deadline the failure set.
            await run.instance.pass()
            await run.instance.pass()
            expect(setIncidentCalls(harness)).toBe(2)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'An assertion again has a key of its own and recreates an incident the platform dropped',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql, core, state } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            await check(sql, unhealthy, 2)
            const [outage] = await sql`SELECT id FROM app.host_check_incidents`
            const key = String(outage?.id)
            const again = { reassertMs: 1 }
            await publisher(harness).instance.pass()
            expect(events(harness)).toEqual([['opened', key]])

            // While nothing is dropped, an assertion again changes nothing and notifies nobody.
            await Bun.sleep(5)
            await publisher(harness, harness.ports, again).instance.pass()
            expect(events(harness)).toEqual([['opened', key]])
            expect(setIncidentCalls(harness)).toBe(2)
            expect(state.receipts.has(`setIncident:${key}-open-r1`)).toBe(true)

            // The platform pauses notifications after a restore and keeps no incident. Its stored
            // answer for the first key must not hide that: the next assertion has a new key.
            core.setNotificationsPaused(true)
            expect(state.incidents.size).toBe(0)
            core.setNotificationsPaused(false)
            await Bun.sleep(5)
            await publisher(harness, harness.ports, again).instance.pass()
            expect(events(harness)).toEqual([
                ['opened', key],
                ['opened', key],
            ])
            expect(state.incidents.get(key)?.status).toBe('open')
            const [row] = await sql`SELECT reassertions FROM app.incident_outbox`
            expect(row?.reassertions).toBe(2)

            // The end is announced once, under its own key.
            await check(sql, healthy, 2)
            await publisher(harness).instance.pass()
            expect(events(harness).at(-1)).toEqual(['resolved', key])
            expect(setIncidentCalls(harness)).toBe(4)
        })
    },
    30_000,
)

linuxDatabaseTest(
    'A failed open assertion does not postpone an end that became due meanwhile',
    async () => {
        await withHandoffHarness({}, async (harness) => {
            const { sql } = harness
            await commit(harness)
            await listHosts(sql)
            await seedPolicy(sql, 'host-app')
            await check(sql, unhealthy, 2)
            // The outage ends while the platform still fails the request that asserts it open.
            const failing: PlatformPorts = {
                ...harness.ports,
                async setIncident() {
                    await check(sql, healthy, 2)
                    throw new Error('The platform is unavailable')
                },
            }
            const slow = { retryMinMs: 600_000, retryMaxMs: 600_000 }
            await publisher(harness, failing, slow).instance.pass()
            const [row] = await sql`
                SELECT desired, next_attempt_at <= clock_timestamp() AS due
                FROM app.incident_outbox`
            expect(row).toMatchObject({ desired: 'resolved', due: true })

            // The next pass announces the outage and its end, without waiting for the failure's delay.
            await publisher(harness, harness.ports, slow).instance.pass()
            expect(events(harness).map(([event]) => event)).toEqual(['opened', 'resolved'])
        })
    },
    30_000,
)
