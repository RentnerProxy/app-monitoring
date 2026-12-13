import { expect, test } from 'bun:test'

import type { SQL } from 'bun'

import { MONITORING_DEFAULTS } from '../lib/monitoring/config.ts'
import { unknownOutcome } from '../lib/monitoring/classify.ts'
import { withDefaults } from '../lib/monitoring/settings.ts'
import type { Outcome } from '../lib/monitoring/types.ts'
import { createCheckStore } from '../server/monitoring/checks.ts'
import { createHostStore } from '../server/monitoring/hosts.ts'
import { createPolicyStore, isoMicroseconds } from '../server/monitoring/policies.ts'
import { prunePolicyHistory, sweepHistory } from '../server/monitoring/retention.ts'
import { lockEngineExclusive, lockEngineShared, setFrozen } from '../server/monitoring/state.ts'
import type { Claim, ListedHost } from '../server/monitoring/types.ts'
import { adminUrl, withAppDatabase } from './support/database.ts'

const databaseTest = test.skipIf(!adminUrl)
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

function host(hostId: string, overrides: Partial<ListedHost> = {}): ListedHost {
    return {
        hostId,
        hostname: `${hostId}.example.net`,
        enabled: true,
        domains: [`${hostId}.example.net`],
        revision: 'r1',
        probeRevision: revision,
        ...overrides,
    }
}

async function seed(
    sql: SQL,
    hostId = 'host-1',
    settings: Partial<typeof MONITORING_DEFAULTS> = {},
) {
    const hosts = createHostStore(sql)
    await hosts.upsertHosts([host(hostId)], new Date())
    const policies = createPolicyStore(sql)
    const result = await policies.savePolicy({
        hostId,
        expectedVersion: null,
        settings: withDefaults({ domain: `${hostId}.example.net`, enabled: true, ...settings }),
    })
    if (result.kind !== 'saved') throw new Error('The policy was not saved')
    return result.policy
}

/** Make every enabled policy due now, the way the passing of time does. */
async function makeDue(sql: SQL) {
    await sql`UPDATE app.host_check_policies SET next_check_at = clock_timestamp() - interval '1 second'`
}

async function check(sql: SQL, outcome: Outcome, revisionSeen = revision) {
    const checks = createCheckStore(sql)
    await makeDue(sql)
    const [claim] = await checks.claimDue(1)
    if (!claim) throw new Error('Nothing is due')
    return { claim, recorded: await checks.complete(claim, outcome, revisionSeen) }
}

// The columns of the built-in monitoring tables that the legacy handoff export
// `rentnerproxy.monitoring` version 1 lists, in snake case.
const exportedColumns = {
    host_check_policies: [
        'id',
        'proxy_host_id',
        'domain',
        'enabled',
        'interval_seconds',
        'timeout_ms',
        'expected_status',
        'failure_threshold',
        'recovery_threshold',
        'retention_days',
        'sample_limit',
        'incident_limit',
        'version',
        'state',
        'failure_count',
        'recovery_count',
        'failure_started_at',
        'recovery_started_at',
        'last_checked_at',
        'last_outcome',
        'last_code',
        'last_duration_ms',
        'last_http_status',
        'next_check_at',
        'created_at',
        'updated_at',
    ],
    host_check_observations: [
        'id',
        'policy_id',
        'policy_version',
        'checked_at',
        'status',
        'code',
        'duration_ms',
        'http_status',
    ],
    host_check_incidents: [
        'id',
        'policy_id',
        'started_at',
        'detected_at',
        'recovery_started_at',
        'recovered_at',
        'failure_code',
        'recovery_code',
        'closed_reason',
        'closed_at',
    ],
}

databaseTest(
    'The tables hold every column of the legacy handoff export format',
    async () => {
        await withAppDatabase(async (sql) => {
            for (const [table, columns] of Object.entries(exportedColumns)) {
                const rows = await sql`
                SELECT column_name FROM information_schema.columns
                WHERE table_schema = 'app' AND table_name = ${table}`
                const present = rows.map((row: { column_name: string }) => row.column_name)
                expect(present).toEqual(expect.arrayContaining(columns))
            }
            // The app's own columns are the only others: leases, the configuration proof, the import mark.
            const extra = await sql`
            SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'app' AND table_name = 'host_check_policies'
                AND column_name <> ALL(${exportedColumns.host_check_policies})`
            expect(extra.map((row: { column_name: string }) => row.column_name).toSorted()).toEqual(
                ['lease_expires_at', 'lease_token', 'probe_revision'],
            )
        })
    },
    20_000,
)

databaseTest(
    'A check is leased once, recorded once and never counted twice',
    async () => {
        await withAppDatabase(async (sql) => {
            const policy = await seed(sql)
            const checks = createCheckStore(sql)
            await makeDue(sql)
            const [claim, ...others] = await checks.claimDue(10)
            expect(others).toHaveLength(0)
            expect(claim).toMatchObject({
                policyId: policy.id,
                hostId: 'host-1',
                domain: 'host-1.example.net',
                expectedStatus: 200,
                timeoutMs: 3_000,
                probeRevision: revision,
            })
            // The lease holds the check back: a second claimer, or a restarted process, gets nothing.
            expect(await checks.claimDue(10)).toEqual([])
            expect(await checks.complete(claim as Claim, healthy, revision)).toBe(true)
            // The same result again, for example after a retry or a restart, records nothing.
            expect(await checks.complete(claim as Claim, healthy, revision)).toBe(false)
            const [counts] = await sql`
            SELECT (SELECT count(*)::int FROM app.host_check_observations) AS observations,
                (SELECT state FROM app.host_check_policies) AS state,
                (SELECT lease_token FROM app.host_check_policies) AS lease`
            expect(counts).toMatchObject({ observations: 1, state: 'healthy', lease: null })
            // The next check is on the cadence, not immediately.
            const [next] = await sql`
            SELECT next_check_at > clock_timestamp() + interval '25 seconds' AS later
            FROM app.host_check_policies`
            expect(next?.later).toBe(true)
        })
    },
    20_000,
)

databaseTest(
    'A result needs its lease and its policy version',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            const checks = createCheckStore(sql)
            await makeDue(sql)
            const [claim] = (await checks.claimDue(1)) as [Claim]
            expect(
                await checks.complete(
                    { ...claim, leaseToken: crypto.randomUUID() },
                    healthy,
                    revision,
                ),
            ).toBe(false)
            expect(
                await checks.complete(
                    { ...claim, version: crypto.randomUUID() },
                    healthy,
                    revision,
                ),
            ).toBe(false)
            // An expired lease belongs to whoever claims the check next.
            await sql`UPDATE app.host_check_policies SET lease_expires_at = clock_timestamp() - interval '1 second'`
            expect(await checks.complete(claim, healthy, revision)).toBe(false)
            const [again] = (await checks.claimDue(1)) as [Claim]
            expect(again.leaseToken).not.toBe(claim.leaseToken)
            // A policy saved meanwhile has a new version: the old result is dropped.
            const policies = createPolicyStore(sql)
            const current = await policies.readPolicy('host-1')
            await policies.savePolicy({
                hostId: 'host-1',
                expectedVersion: current?.version ?? null,
                settings: withDefaults({
                    domain: 'host-1.example.net',
                    enabled: true,
                    intervalSeconds: 120,
                }),
            })
            expect(await checks.complete(again, healthy, revision)).toBe(false)
            const [rows] = await sql`SELECT count(*)::int AS total FROM app.host_check_observations`
            expect(rows?.total).toBe(0)
        })
    },
    20_000,
)

databaseTest(
    'Outages open after the failure threshold and close after the recovery threshold',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            const states: string[] = []
            for (const outcome of [
                unhealthy,
                unhealthy,
                unhealthy,
                healthy,
                unhealthy,
                healthy,
                healthy,
            ]) {
                await check(sql, outcome)
                const [row] =
                    await sql`SELECT state, failure_count, recovery_count FROM app.host_check_policies`
                states.push(`${row?.state}:${row?.failure_count}:${row?.recovery_count}`)
            }
            expect(states).toEqual([
                'unknown:1:0',
                'unknown:2:0',
                'unhealthy:0:0', // the third failure in a row is an outage
                'unhealthy:0:1',
                'unhealthy:0:0', // a failure interrupts the recovery streak
                'unhealthy:0:1',
                'healthy:0:0', // the second success in a row ends it
            ])
            const incidents = await sql`
            SELECT failure_code, recovery_code, closed_reason FROM app.host_check_incidents`
            expect(incidents).toEqual([
                {
                    failure_code: 'upstream_unreachable',
                    recovery_code: 'expected_status',
                    closed_reason: 'recovered',
                },
            ])
            const [observations] =
                await sql`SELECT count(*)::int AS total FROM app.host_check_observations`
            expect(observations?.total).toBe(7)
        })
    },
    20_000,
)

databaseTest(
    'An unknown check keeps the state and interrupts the streak',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            await check(sql, unhealthy)
            await check(sql, unhealthy)
            await check(sql, unknownOutcome('busy'))
            const [row] =
                await sql`SELECT state, failure_count, last_outcome, last_code FROM app.host_check_policies`
            expect(row).toMatchObject({
                state: 'unknown',
                failure_count: 0,
                last_outcome: 'unknown',
                last_code: 'busy',
            })
        })
    },
    20_000,
)

databaseTest(
    'Restricted probes are retained as unknown without changing prior checks or closing an outage',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql, 'host-1', { failureThreshold: 1 })
            await check(sql, { ...unhealthy, durationMs: 0 })
            const [incident] = await sql`SELECT * FROM app.host_check_incidents`
            expect(incident).toMatchObject({
                failure_code: 'upstream_unreachable',
                closed_reason: null,
            })
            expect((await check(sql, unknownOutcome('probe_restricted'))).recorded).toBe(true)
            const policy = await createPolicyStore(sql).readPolicy('host-1')
            expect(policy).toMatchObject({
                state: 'unhealthy',
                lastOutcome: 'unknown',
                lastCode: 'probe_restricted',
                lastDurationMs: null,
                lastHttpStatus: null,
            })
            expect(
                await sql`
                    SELECT status, code, duration_ms, http_status
                    FROM app.host_check_observations ORDER BY checked_at, id`,
            ).toEqual([
                {
                    status: 'unhealthy',
                    code: 'upstream_unreachable',
                    duration_ms: 0,
                    http_status: null,
                },
                {
                    status: 'unknown',
                    code: 'probe_restricted',
                    duration_ms: null,
                    http_status: null,
                },
            ])
            expect(await sql`SELECT * FROM app.host_check_incidents`).toEqual([incident])
        })
    },
    20_000,
)

databaseTest(
    'A changed probe revision starts over and ends the open outage',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql, 'host-1', { failureThreshold: 1 })
            await check(sql, unhealthy)
            const [open] =
                await sql`SELECT count(*)::int AS total FROM app.host_check_incidents WHERE closed_reason IS NULL`
            expect(open?.total).toBe(1)
            await check(sql, healthy, 'b'.repeat(64))
            const [row] = await sql`
            SELECT p.state, p.probe_revision, i.closed_reason
            FROM app.host_check_policies p JOIN app.host_check_incidents i ON i.policy_id = p.id`
            expect(row).toMatchObject({
                state: 'healthy',
                probe_revision: 'b'.repeat(64),
                closed_reason: 'policy_changed',
            })
        })
    },
    20_000,
)

databaseTest(
    'An imported open outage continues with the first check and is not reset',
    async () => {
        await withAppDatabase(async (sql) => {
            const policy = await seed(sql, 'host-1', { recoveryThreshold: 2 })
            // What the legacy handoff import leaves: an unhealthy state, an open outage and no revision.
            await sql`UPDATE app.host_check_policies SET state = 'unhealthy', probe_revision = NULL WHERE id = ${policy.id}::uuid`
            await sql`
            INSERT INTO app.host_check_incidents (policy_id, started_at, detected_at, failure_code, imported)
            VALUES (${policy.id}::uuid, now() - interval '1 hour', now() - interval '59 minutes',
                'upstream_timeout', true)`
            await check(sql, healthy)
            const [mid] = await sql`SELECT state, recovery_count FROM app.host_check_policies`
            expect(mid).toMatchObject({ state: 'unhealthy', recovery_count: 1 })
            await check(sql, healthy)
            const [after] = await sql`
            SELECT p.state, i.closed_reason, i.imported
            FROM app.host_check_policies p JOIN app.host_check_incidents i ON i.policy_id = p.id`
            expect(after).toMatchObject({
                state: 'healthy',
                closed_reason: 'recovered',
                imported: true,
            })
        })
    },
    20_000,
)

databaseTest(
    'Two claimers never lease the same check',
    async () => {
        await withAppDatabase(async (sql) => {
            for (let index = 0; index < 12; index += 1) await seed(sql, `host-${index}`)
            await makeDue(sql)
            const checks = createCheckStore(sql)
            const [first, second] = await Promise.all([checks.claimDue(8), checks.claimDue(8)])
            const ids = [...(first ?? []), ...(second ?? [])].map(({ policyId }) => policyId)
            expect(ids).toHaveLength(12)
            expect(new Set(ids).size).toBe(12)
        })
    },
    20_000,
)

databaseTest(
    'Only enabled policies of active hosts with the domain and a revision are due',
    async () => {
        await withAppDatabase(async (sql) => {
            const hosts = createHostStore(sql)
            const checks = createCheckStore(sql)
            for (const id of [
                'active',
                'disabled-host',
                'no-domain',
                'no-revision',
                'gone',
                'off',
            ]) {
                await seed(sql, id)
            }
            await hosts.upsertHosts(
                [
                    host('active'),
                    host('disabled-host', { enabled: false }),
                    host('no-domain', { domains: ['other.example.net'] }),
                    host('no-revision', { probeRevision: null }),
                    host('off'),
                ],
                new Date(Date.now() + 1_000),
            )
            await hosts.markMissing(new Date(Date.now() + 500))
            await sql`UPDATE app.host_check_policies SET enabled = false WHERE proxy_host_id = 'off'`
            await makeDue(sql)
            const due = await checks.claimDue(10)
            expect(due.map(({ hostId }) => hostId)).toEqual(['active'])
            expect(await hosts.readHost('gone')).toBeNull()
            expect((await hosts.readHost('active'))?.probeRevision).toBe(revision)
        })
    },
    20_000,
)

databaseTest(
    'Releasing a lease keeps the check due, or delays it',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            const checks = createCheckStore(sql)
            await makeDue(sql)
            const [claim] = (await checks.claimDue(1)) as [Claim]
            await checks.release([claim])
            expect(await checks.claimDue(1)).toHaveLength(1)
            const [claimed] = (await sql`SELECT lease_token FROM app.host_check_policies`) as {
                lease_token: string
            }[]
            await checks.release([{ ...claim, leaseToken: claimed?.lease_token ?? '' }], 30_000)
            expect(await checks.claimDue(1)).toEqual([])
            const due = await checks.nextDueAt()
            expect(due).toBeGreaterThan(Date.now() + 20_000)
        })
    },
    20_000,
)

databaseTest(
    'The frozen engine claims nothing, records nothing and keeps every policy',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            const checks = createCheckStore(sql)
            const policies = createPolicyStore(sql)
            await makeDue(sql)
            const [claim] = (await checks.claimDue(1)) as [Claim]
            await setFrozen(sql, true)
            expect(await checks.complete(claim, healthy, revision)).toBe(false)
            await makeDue(sql)
            await sql`UPDATE app.host_check_policies SET lease_token = NULL, lease_expires_at = NULL`
            expect(await checks.claimDue(10)).toEqual([])
            expect(await checks.nextDueAt()).toBeNull()
            expect(await sweepHistory(sql)).toBe(false)
            const current = await policies.readPolicy('host-1')
            expect(
                await policies.savePolicy({
                    hostId: 'host-1',
                    expectedVersion: current?.version ?? null,
                    settings: withDefaults({
                        domain: 'host-1.example.net',
                        enabled: true,
                        intervalSeconds: 90,
                    }),
                }),
            ).toEqual({ kind: 'frozen' })
            await setFrozen(sql, false)
            expect(await checks.claimDue(10)).toHaveLength(1)
        })
    },
    20_000,
)

databaseTest(
    'Saving a policy replaces it, ends its outage and rejects a stale version',
    async () => {
        await withAppDatabase(async (sql) => {
            const policies = createPolicyStore(sql)
            const first = await seed(sql, 'host-1', { failureThreshold: 1 })
            await check(sql, unhealthy)
            const settings = withDefaults({ domain: 'host-1.example.net', enabled: false })
            // The old version no longer matches.
            expect(
                await policies.savePolicy({
                    hostId: 'host-1',
                    expectedVersion: crypto.randomUUID(),
                    settings,
                }),
            ).toEqual({ kind: 'conflict' })
            const saved = await policies.savePolicy({
                hostId: 'host-1',
                expectedVersion: first.version,
                settings,
            })
            expect(saved.kind).toBe('saved')
            // A repeated save of the same settings is a no-op, not a conflict.
            const repeated = await policies.savePolicy({
                hostId: 'host-1',
                expectedVersion: first.version,
                settings,
            })
            expect(repeated.kind).toBe('unchanged')
            const [row] = await sql`
            SELECT p.state, p.last_checked_at, i.closed_reason FROM app.host_check_policies p
            JOIN app.host_check_incidents i ON i.policy_id = p.id`
            expect(row).toMatchObject({
                state: 'unknown',
                last_checked_at: null,
                closed_reason: 'monitoring_disabled',
            })
            // Creating a policy that exists, or replacing one that does not, is a conflict as well.
            expect(
                await policies.savePolicy({
                    hostId: 'host-1',
                    expectedVersion: null,
                    settings: withDefaults({ domain: 'host-1.example.net', intervalSeconds: 45 }),
                }),
            ).toEqual({ kind: 'conflict' })
            expect(
                await policies.savePolicy({
                    hostId: 'other',
                    expectedVersion: crypto.randomUUID(),
                    settings,
                }),
            ).toEqual({ kind: 'conflict' })
        })
    },
    20_000,
)

async function insertObservations(sql: SQL, policyId: string, count: number, agoDays: number) {
    await sql`
        INSERT INTO app.host_check_observations (policy_id, policy_version, checked_at, status, code)
        SELECT ${policyId}::uuid, uuidv7(),
            clock_timestamp() - ${agoDays} * interval '1 day' + n * interval '1 second',
            'healthy', 'expected_status'
        FROM generate_series(1, ${count}) AS n`
}

databaseTest(
    'A policy keeps its sample limit and retention days',
    async () => {
        await withAppDatabase(async (sql) => {
            const policy = await seed(sql, 'host-1', { sampleLimit: 10, retentionDays: 3 })
            const retained = {
                id: policy.id,
                retentionDays: 3,
                sampleLimit: 10,
                incidentLimit: 100,
            }
            await insertObservations(sql, policy.id, 25, 0)
            await prunePolicyHistory(sql, retained)
            const [kept] = await sql`SELECT count(*)::int AS total FROM app.host_check_observations`
            expect(kept?.total).toBe(10)
            // The newest ten stay, not the oldest.
            const [newest] =
                await sql`SELECT min(checked_at) > clock_timestamp() - interval '1 minute' AS recent FROM app.host_check_observations`
            expect(newest?.recent).toBe(true)
        })
    },
    20_000,
)

databaseTest(
    'A policy drops samples older than its retention days even below the sample limit',
    async () => {
        await withAppDatabase(async (sql) => {
            const policy = await seed(sql, 'host-1', { sampleLimit: 100, retentionDays: 3 })
            await insertObservations(sql, policy.id, 5, 5)
            await insertObservations(sql, policy.id, 3, 1)
            await prunePolicyHistory(sql, {
                id: policy.id,
                retentionDays: 3,
                sampleLimit: 100,
                incidentLimit: 100,
            })
            const [rows] = await sql`
                SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE checked_at < clock_timestamp() - interval '3 days')::int AS old
                FROM app.host_check_observations`
            expect(rows).toEqual({ total: 3, old: 0 })
        })
    },
    20_000,
)

databaseTest(
    'The sweep deletes at most one page across many policies, fairly',
    async () => {
        await withAppDatabase(async (sql) => {
            await sql`
                INSERT INTO app.host_check_policies (proxy_host_id, domain, retention_days)
                SELECT 'host-' || n, 'host-' || n || '.example.net', 1
                FROM generate_series(1, 600) AS n`
            await sql`
                INSERT INTO app.host_check_observations
                    (policy_id, policy_version, checked_at, status, code)
                SELECT p.id, p.version, clock_timestamp() - interval '3 days' + o * interval '1 second',
                    'healthy', 'expected_status'
                FROM app.host_check_policies p CROSS JOIN generate_series(1, 9) AS o`
            expect(await sweepHistory(sql)).toBe(true)
            const [after] = await sql`
                SELECT count(*)::int AS total,
                    count(DISTINCT policy_id) FILTER (WHERE true)::int AS policies
                FROM app.host_check_observations`
            // 5,400 samples are past their retention; one sweep removes a page of 4,096.
            expect(after?.total).toBe(5_400 - 4_096)
            // Fair: every policy lost at least one sample before any lost all nine.
            const [fair] = await sql`
                SELECT count(*)::int AS untouched FROM (
                    SELECT policy_id FROM app.host_check_observations
                    GROUP BY policy_id HAVING count(*) = 9
                ) full_policies`
            expect(fair?.untouched).toBeLessThan(600)
        })
    },
    30_000,
)

databaseTest(
    'A claimer skips a policy another process is locking instead of waiting for it',
    async () => {
        await withAppDatabase(async (sql) => {
            for (const id of ['host-1', 'host-2', 'host-3']) await seed(sql, id)
            await makeDue(sql)
            const checks = createCheckStore(sql)
            let release: () => void = () => undefined
            const held = Promise.withResolvers<void>()
            const holder = sql.begin(async (transaction) => {
                await transaction`
                    SELECT id FROM app.host_check_policies
                    WHERE proxy_host_id = 'host-1' FOR UPDATE`
                held.resolve()
                await new Promise<void>((resolve) => {
                    release = resolve
                })
            })
            await held.promise
            try {
                const claimed = await Promise.race([
                    checks.claimDue(10),
                    Bun.sleep(3_000).then(() => 'blocked' as const),
                ])
                expect(claimed).not.toBe('blocked')
                expect(
                    Array.isArray(claimed) ? claimed.map(({ hostId }) => hostId).toSorted() : [],
                ).toEqual(['host-2', 'host-3'])
            } finally {
                release()
                await holder
            }
        })
    },
    20_000,
)

databaseTest(
    'Closed outages follow the incident limit, and open outages stay',
    async () => {
        await withAppDatabase(async (sql) => {
            const policy = await seed(sql, 'host-1', { incidentLimit: 3 })
            for (let index = 0; index < 6; index += 1) {
                await sql`
                INSERT INTO app.host_check_incidents
                    (policy_id, started_at, detected_at, recovery_started_at, recovered_at,
                     failure_code, recovery_code, closed_reason, closed_at)
                VALUES (${policy.id}::uuid, now() - ${index + 10} * interval '1 minute',
                    now() - ${index + 9} * interval '1 minute', now() - ${index + 8} * interval '1 minute',
                    now() - ${index + 8} * interval '1 minute', 'upstream_timeout', 'expected_status',
                    'recovered', now() - ${index + 8} * interval '1 minute')`
            }
            await sql`
            INSERT INTO app.host_check_incidents (policy_id, started_at, detected_at, failure_code)
            VALUES (${policy.id}::uuid, now() - interval '1 minute', now() - interval '30 seconds', 'tls_failed')`
            await prunePolicyHistory(sql, {
                id: policy.id,
                retentionDays: 7,
                sampleLimit: 1440,
                incidentLimit: 3,
            })
            const [rows] = await sql`
            SELECT count(*) FILTER (WHERE closed_reason IS NULL)::int AS open,
                count(*) FILTER (WHERE closed_reason IS NOT NULL)::int AS closed
            FROM app.host_check_incidents`
            // The open outage counts against the limit: two closed ones remain beside it.
            expect(rows).toEqual({ open: 1, closed: 2 })
        })
    },
    20_000,
)

databaseTest(
    'The sweep is bounded and shares the global ceiling between policies',
    async () => {
        await withAppDatabase(async (sql) => {
            const policy = await seed(sql, 'host-1', { retentionDays: 1 })
            await insertObservations(sql, policy.id, 5_000, 3)
            expect(await sweepHistory(sql)).toBe(true)
            const [after] =
                await sql`SELECT count(*)::int AS total FROM app.host_check_observations`
            // One sweep deletes at most one page of 4,096 rows.
            expect(after?.total).toBe(5_000 - 4_096)
            expect(await sweepHistory(sql)).toBe(true)
            const [done] = await sql`SELECT count(*)::int AS total FROM app.host_check_observations`
            expect(done?.total).toBe(0)
        })
    },
    30_000,
)

databaseTest(
    'Policies of hosts that no listing contained for a month are removed',
    async () => {
        await withAppDatabase(async (sql) => {
            const hosts = createHostStore(sql)
            const policy = await seed(sql, 'host-1')
            await insertObservations(sql, policy.id, 3, 0)
            await seed(sql, 'host-2')
            await hosts.markMissing(new Date(Date.now() + 1_000))
            await sql`UPDATE app.proxy_hosts SET missing_since = now() - interval '29 days' WHERE host_id = 'host-2'`
            await sql`UPDATE app.proxy_hosts SET missing_since = now() - interval '31 days' WHERE host_id = 'host-1'`
            await sweepHistory(sql)
            const rows = await sql`SELECT proxy_host_id FROM app.host_check_policies`
            expect(rows.map((row: { proxy_host_id: string }) => row.proxy_host_id)).toEqual([
                'host-2',
            ])
            const [history] =
                await sql`SELECT count(*)::int AS total FROM app.host_check_observations`
            expect(history?.total).toBe(0)
            const [cached] = await sql`SELECT count(*)::int AS total FROM app.proxy_hosts`
            expect(cached?.total).toBe(1)
        })
    },
    20_000,
)

databaseTest(
    'History pages keep microsecond order and the overview pages by host',
    async () => {
        await withAppDatabase(async (sql) => {
            const policies = createPolicyStore(sql)
            const policy = await seed(sql, 'host-1')
            await seed(sql, 'host-2')
            await seed(sql, 'host-3')
            // Three samples within one millisecond: only the microseconds tell them apart.
            await sql`
            INSERT INTO app.host_check_observations (policy_id, policy_version, checked_at, status, code)
            VALUES (${policy.id}::uuid, uuidv7(), '2026-01-01T00:00:00.000100Z', 'healthy', 'expected_status'),
                (${policy.id}::uuid, uuidv7(), '2026-01-01T00:00:00.000200Z', 'unhealthy', 'upstream_timeout'),
                (${policy.id}::uuid, uuidv7(), '2026-01-01T00:00:00.000300Z', 'healthy', 'expected_status')`
            const first = await policies.readHistory({ hostId: 'host-1', status: 'all', limit: 2 })
            expect(first?.samples.map((sample) => sample.checkedAt)).toEqual([
                '2026-01-01T00:00:00.000300Z',
                '2026-01-01T00:00:00.000200Z',
            ])
            expect(first?.nextCursor?.checkedAt).toBe('2026-01-01T00:00:00.000200Z')
            const second = await policies.readHistory({
                hostId: 'host-1',
                status: 'all',
                limit: 2,
                before: first?.nextCursor ?? { checkedAt: '', id: '' },
            })
            expect(second?.samples.map((sample) => sample.checkedAt)).toEqual([
                '2026-01-01T00:00:00.000100Z',
            ])
            expect(second?.nextCursor).toBeNull()
            const failed = await policies.readHistory({
                hostId: 'host-1',
                status: 'unhealthy',
                limit: 10,
            })
            expect(failed?.samples.map((sample) => sample.code)).toEqual(['upstream_timeout'])
            expect(
                await policies.readHistory({ hostId: 'unknown', status: 'all', limit: 10 }),
            ).toBeNull()

            const page = await policies.readOverview(2, undefined)
            expect(page.entries.map((entry) => entry.hostId)).toEqual(['host-1', 'host-2'])
            expect(page.nextCursor).toBe('host-2')
            const rest = await policies.readOverview(2, page.nextCursor ?? undefined)
            expect(rest.entries.map((entry) => entry.hostId)).toEqual(['host-3'])
            expect(rest.nextCursor).toBeNull()
            const monitored = await policies.readMonitored(2)
            expect(monitored.map(({ policy }) => policy.hostId)).toEqual(['host-1', 'host-2'])
        })
    },
    20_000,
)

test('Microsecond timestamps keep their full precision', () => {
    expect(isoMicroseconds('2026-01-01 00:00:00.000100')).toBe('2026-01-01T00:00:00.000100Z')
    expect(isoMicroseconds('2026-01-01 00:00:00')).toBe('2026-01-01T00:00:00.000000Z')
    expect(isoMicroseconds(null)).toBeNull()
})

/** Run a transaction that holds a freeze lock until released, and wait until it holds it. */
async function holdLock(
    sql: SQL,
    mode: 'shared' | 'exclusive',
    write?: (tx: SQL) => Promise<void>,
) {
    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const done = sql.begin(async (transaction) => {
        if (mode === 'shared') await lockEngineShared(transaction)
        else await lockEngineExclusive(transaction)
        await write?.(transaction)
        held.resolve()
        await release.promise
    })
    await held.promise
    // A failing test must not leave the transaction open.
    setTimeout(() => release.resolve(), 3_000).unref()
    return { release: () => release.resolve(), done }
}

/** True when the promise has not settled after the given time. */
async function stillPending(promise: Promise<unknown>, milliseconds = 400) {
    const settled = Symbol('settled')
    const outcome = await Promise.race([
        promise.then(
            () => settled,
            () => settled,
        ),
        Bun.sleep(milliseconds).then(() => 'pending' as const),
    ])
    return outcome === 'pending'
}

databaseTest(
    'Freezing waits for a writer that read "unfrozen", and a writer after it sees the freeze',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            const checks = createCheckStore(sql)
            await makeDue(sql)
            const [claim] = (await checks.claimDue(1)) as [Claim]
            // A writer that has read "unfrozen" and has not committed yet.
            const writer = await holdLock(sql, 'shared', async (transaction) => {
                const rows =
                    await transaction`SELECT 1 FROM app.app_state WHERE key = 'engine.frozen'`
                expect(rows).toHaveLength(0)
            })
            const frozen = setFrozen(sql, true)
            expect(await stillPending(frozen)).toBe(true)
            writer.release()
            await writer.done
            await frozen
            // Everything after the freeze sees it.
            expect(await checks.complete(claim, healthy, revision)).toBe(false)
            await makeDue(sql)
            expect(await checks.claimDue(10)).toEqual([])
            expect(await sweepHistory(sql)).toBe(false)
            const saved = await createPolicyStore(sql).savePolicy({
                hostId: 'host-1',
                expectedVersion: null,
                settings: withDefaults({ domain: 'host-1.example.net' }),
            })
            expect(saved.kind).toBe('frozen')
        })
    },
    20_000,
)

// One connection pool serves the writer and the freeze, so each writer is tried on its own.
const writers: [string, (sql: SQL, leased: Claim) => Promise<unknown>, unknown][] = [
    ['the claim', (sql) => createCheckStore(sql).claimDue(10), []],
    [
        'the result',
        (sql, leased) => createCheckStore(sql).complete(leased, healthy, revision),
        false,
    ],
    [
        'the policy save',
        async (sql) =>
            (
                await createPolicyStore(sql).savePolicy({
                    hostId: 'host-1',
                    expectedVersion: null,
                    settings: withDefaults({ domain: 'host-1.example.net' }),
                })
            ).kind,
        'frozen',
    ],
    ['the retention sweep', (sql) => sweepHistory(sql), false],
]

for (const [name, write, expected] of writers) {
    databaseTest(
        `${name} waits while the freeze changes, then sees the new flag`,
        async () => {
            await withAppDatabase(async (sql) => {
                await seed(sql)
                await makeDue(sql)
                const [leased] = (await createCheckStore(sql).claimDue(1)) as [Claim]
                await makeDue(sql)
                // A freeze that has set the flag but not committed yet: the flag is not visible.
                const freezing = await holdLock(sql, 'exclusive', async (transaction) => {
                    await transaction`
                        INSERT INTO app.app_state (key, value) VALUES ('engine.frozen', 'true'::jsonb)`
                })
                const pending = write(sql, leased)
                expect(await stillPending(pending, 400)).toBe(true)
                freezing.release()
                await freezing.done
                expect(await pending).toEqual(expected)
            })
        },
        20_000,
    )
}

databaseTest(
    'Thawing lets every writer proceed again',
    async () => {
        await withAppDatabase(async (sql) => {
            await seed(sql)
            const checks = createCheckStore(sql)
            await setFrozen(sql, true)
            await makeDue(sql)
            expect(await checks.claimDue(10)).toEqual([])
            await setFrozen(sql, false)
            const [claim] = (await checks.claimDue(10)) as [Claim]
            expect(claim).toBeDefined()
            expect(await checks.complete(claim, healthy, revision)).toBe(true)
            expect(await sweepHistory(sql)).toBe(true)
            const current = await createPolicyStore(sql).readPolicy('host-1')
            const saved = await createPolicyStore(sql).savePolicy({
                hostId: 'host-1',
                expectedVersion: current?.version ?? null,
                settings: withDefaults({ domain: 'host-1.example.net', intervalSeconds: 90 }),
            })
            expect(saved.kind).toBe('saved')
        })
    },
    20_000,
)

databaseTest(
    'Writers run in parallel with each other: the lock they share does not serialize them',
    async () => {
        await withAppDatabase(async (sql) => {
            // Both transactions must be inside at the same time to pass the barrier.
            let inside = 0
            const both = Promise.withResolvers<void>()
            const writer = () =>
                sql.begin(async (transaction) => {
                    await lockEngineShared(transaction)
                    inside += 1
                    if (inside === 2) both.resolve()
                    await both.promise
                })
            const outcome = await Promise.race([
                Promise.all([writer(), writer()]).then(() => 'parallel' as const),
                Bun.sleep(3_000).then(() => 'serialized' as const),
            ])
            expect(outcome).toBe('parallel')
        })
    },
    20_000,
)
