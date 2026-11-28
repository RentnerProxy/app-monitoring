import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SQL } from 'bun'

import { dropDevDatabase } from '../../scripts/dev/database.ts'
import { createDevPlatformState } from '../../scripts/dev/platform-state.ts'
import { startDevRuntime } from '../../scripts/dev/runtime.ts'
import { adminUrl, queryAdminUrl } from './support/database.ts'
import { exportParts, ids, platformHosts } from './support/handoff.ts'

type Runtime = Awaited<ReturnType<typeof startDevRuntime>>

async function operation(runtime: Runtime, id: string, input: Record<string, unknown>) {
    const response = await runtime.callOperation(id, input)
    return { status: response.status, body: (await response.json()) as Record<string, any> }
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const value = await read()
        if (value !== undefined) return value
        if (Date.now() > deadline) throw new Error('Timed out')
        await Bun.sleep(50)
    }
}

test.skipIf(process.platform !== 'linux' || !adminUrl)(
    'The real backend hands monitoring over, continues the open outage, and keeps every notice once across restarts',
    async () => {
        if (!adminUrl) return
        const dataDirectory = await mkdtemp(join(tmpdir(), 'monitoring-handoff-test-'))
        const databaseName = 'test_' + randomBytes(6).toString('hex')
        const executable = process.env.MONITORING_APP_EXECUTABLE
        const state = createDevPlatformState({ parts: exportParts() })
        // Which hosts the stub reports as unreachable. The exported outage's host still is.
        const down = new Set(['down.example.net'])
        const options = {
            ...(executable && { executable }),
            dataDirectory,
            databaseAdminUrl: queryAdminUrl(adminUrl),
            databaseName,
            hosts: platformHosts,
            state,
            probe: (target: { domain: string }) =>
                down.has(target.domain)
                    ? {
                          outcome: 'probed',
                          probeRevision: 'a'.repeat(64),
                          durationMs: 7,
                          httpStatus: null,
                          failure: { stage: 'upstream', code: 'upstream_unreachable' },
                      }
                    : undefined,
        }
        const events = () => state.events.map(({ event, key }) => [event, key])
        const calls = () => state.calls.get('setIncident') ?? 0
        let database: SQL | undefined
        /** Make every policy due now: the checks are 30 s apart at the least. */
        const makeDue = async () => {
            await database?.unsafe(
                `UPDATE app.host_check_policies SET next_check_at = now() - interval '1 second',
                    lease_token = NULL, lease_expires_at = NULL`,
            )
        }
        const outages = async (runtime: Runtime, hostId: string) =>
            (await operation(runtime, 'get-host-history', { hostId })).body.outages as {
                id: string
                closedReason: string | null
            }[]

        try {
            // The platform rejects every commit until the test releases it: the app has
            // imported and holds back for as long as the assertions need, however slow they are.
            const rejectCommits = {
                operation: 'commitLegacyHandoff',
                status: 500,
                code: 'platformUnavailable',
                skip: 0,
                remaining: Number.MAX_SAFE_INTEGER,
            }
            state.faults.push(rejectCommits)
            const first = await startDevRuntime(options)
            try {
                await until(() => (state.calls.get('commitLegacyHandoff') ?? 0) >= 1 || undefined)
                await Bun.sleep(300)
                expect(state.handoff.owner).toBe('exported')
                expect(state.handoff.commits).toBe(0)
                expect(first.core.probes).toEqual([])
                const frozen = await operation(first, 'save-host-policy', {
                    hostId: 'host-slow',
                    expectedVersion: null,
                    settings: { domain: 'slow.example.net', enabled: true },
                })
                expect(frozen.status).toBe(409)
                expect(frozen.body).toMatchObject({ code: 'engineFrozen' })
                expect(first.core.probes).toEqual([])
                rejectCommits.remaining = 0

                // Once the platform commits, the engine runs and the outage is continued.
                await until(() => (events().length > 0 ? true : undefined))
                expect(state.handoff.owner).toBe('committed')
                expect(state.handoff.commits).toBe(1)
                expect(events()).toEqual([['continued', ids.openOutage]])
                await until(() => (first.core.probes.length > 0 ? true : undefined))
                expect(state.incidents.get(ids.openOutage)).toMatchObject({
                    status: 'open',
                    continuation: true,
                    resourceId: 'host-down',
                })
                // The imported history and the open outage are served under their exported IDs.
                const history = await outages(first, 'host-down')
                expect(history).toHaveLength(1)
                expect(history[0]).toMatchObject({ id: ids.openOutage, closedReason: null })
                expect((await outages(first, 'host-app')).map(({ id }) => id)).toEqual([
                    ids.recoveredOutage,
                ])
                const policy = await operation(first, 'get-host-policy', { hostId: 'host-slow' })
                expect(policy.body.policy.settings).toMatchObject({ timeoutMs: 10_000 })
                // No probe asks for more than the 8 s of the contract.
                expect(first.core.probes.flat().every(({ timeoutMs }) => timeoutMs <= 8_000)).toBe(
                    true,
                )
            } finally {
                await first.stop()
            }
            expect(calls()).toBe(1)

            // The app restarts: nothing is imported, committed or asserted again.
            const second = await startDevRuntime({
                ...options,
                generation: 2,
                launcher: 'candidate',
            })
            try {
                database = new SQL({
                    adapter: 'postgres',
                    url: (await Bun.file(join(dataDirectory, 'database-url')).text()).trim(),
                    max: 1,
                })
                // The engine runs again: the checks are due, and the outage's host still is down.
                await makeDue()
                await until(() => (second.core.probes.length > 0 ? true : undefined))
                await Bun.sleep(1_500)
                expect(state.handoff.begins).toBe(1)
                expect(state.handoff.commits).toBe(1)
                expect(state.handoff.partReads).toHaveLength(state.handoff.parts.length)
                expect(events()).toEqual([['continued', ids.openOutage]])
                expect(calls()).toBe(1)

                // The host answers again: the engine's own observation resolves the outage once.
                down.delete('down.example.net')
                await makeDue()
                await until(() => (events().length === 2 ? true : undefined))
                expect(events()).toEqual([
                    ['continued', ids.openOutage],
                    ['resolved', ids.openOutage],
                ])
                expect((await outages(second, 'host-down'))[0]).toMatchObject({
                    id: ids.openOutage,
                    closedReason: 'recovered',
                })

                // A new outage of a host the app monitors from now on is announced once.
                const current = await operation(second, 'get-host-policy', { hostId: 'host-slow' })
                const saved = await operation(second, 'save-host-policy', {
                    hostId: 'host-slow',
                    expectedVersion: current.body.policy.version,
                    settings: {
                        domain: 'slow.example.net',
                        enabled: true,
                        intervalSeconds: 30,
                        failureThreshold: 1,
                        recoveryThreshold: 1,
                    },
                })
                expect(saved.status).toBe(200)
                down.add('slow.example.net')
                await makeDue()
                await until(() => (events().length === 3 ? true : undefined))
            } finally {
                await second.stop()
            }
            const [slow] = state.events.slice(2)
            expect(slow?.event).toBe('opened')
            expect(slow?.resourceId).toBe('host-slow')
            const slowKey = slow!.key
            expect(slowKey).not.toBe(ids.openOutage)

            // Restart in the middle of the new outage: it is not announced again.
            const third = await startDevRuntime({
                ...options,
                generation: 3,
                launcher: 'candidate',
            })
            try {
                await makeDue()
                await until(() => (third.core.probes.length > 0 ? true : undefined))
                await Bun.sleep(1_500)
                expect(events()).toHaveLength(3)
                down.delete('slow.example.net')
                await makeDue()
                await until(() => (events().length === 4 ? true : undefined))
                expect(events()[3]).toEqual(['resolved', slowKey])
                await Bun.sleep(1_500)
            } finally {
                await third.stop()
            }
            expect(events()).toEqual([
                ['continued', ids.openOutage],
                ['resolved', ids.openOutage],
                ['opened', slowKey],
                ['resolved', slowKey],
            ])
            // One request per state of each outage: no state was sent twice.
            expect(calls()).toBe(4)
        } finally {
            await database?.close()
            await dropDevDatabase(adminUrl, databaseName)
            await rm(dataDirectory, { recursive: true, force: true })
        }
    },
    120_000,
)
