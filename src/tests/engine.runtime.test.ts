import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseProtocolDocument } from '@rentnerproxy/app-contracts'

import { startDevRuntime } from '../../scripts/dev/runtime.ts'
import { dropDevDatabase } from '../../scripts/dev/database.ts'
import { adminUrl, queryAdminUrl } from './support/database.ts'

type Runtime = Awaited<ReturnType<typeof startDevRuntime>>

const hosts = [
    { id: 'host-app', hostname: 'app.example.net' },
    { id: 'host-down', hostname: 'down.example.net' },
    { id: 'host-off', hostname: 'off.example.net', enabled: false },
]
const probe = (target: { domain: string }) =>
    target.domain === 'down.example.net'
        ? {
              outcome: 'probed',
              probeRevision: 'a'.repeat(64),
              durationMs: 7,
              httpStatus: null,
              failure: { stage: 'upstream', code: 'upstream_unreachable' },
          }
        : undefined

async function operation(runtime: Runtime, id: string, input: Record<string, unknown>) {
    const response = await runtime.callOperation(id, input)
    return { status: response.status, body: (await response.json()) as Record<string, any> }
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const value = await read()
        if (value !== undefined) return value
        if (Date.now() > deadline) throw new Error('Timed out')
        await Bun.sleep(50)
    }
}

async function samples(runtime: Runtime, limit = 1_000) {
    const response = await runtime.callProvider({ profile: 'monitoring', payload: { limit } })
    expect(response.status).toBe(200)
    const result = parseProtocolDocument('ProviderResult', await response.json())
    return (result.payload as { samples: Record<string, any>[] }).samples
}

test.skipIf(process.platform !== 'linux' || !adminUrl)(
    'The real backend lists, probes, records and serves, and keeps its state across a restart',
    async () => {
        if (!adminUrl) return
        const dataDirectory = await mkdtemp(join(tmpdir(), 'monitoring-engine-test-'))
        const databaseName = 'test_' + randomBytes(6).toString('hex')
        const executable = process.env.MONITORING_APP_EXECUTABLE
        const options = {
            ...(executable && { executable }),
            dataDirectory,
            databaseAdminUrl: queryAdminUrl(adminUrl),
            databaseName,
            hosts,
            probe,
        }
        try {
            const first = await startDevRuntime(options)
            try {
                // The first pass lists the hosts of the grant into the app.
                const overview = await until(async () => {
                    const { body } = await operation(first, 'get-overview', { limit: 10 })
                    return body.hosts.length === 3 ? body : undefined
                })
                expect(overview.hosts.map((host: { hostId: string }) => host.hostId)).toEqual([
                    'host-app',
                    'host-down',
                    'host-off',
                ])
                expect(
                    overview.hosts.every((host: { monitored: boolean }) => !host.monitored),
                ).toBe(true)
                // The result is the list and an opaque cursor, nothing else; the cursor pages on.
                expect(Object.keys(overview).toSorted()).toEqual(['hosts', 'nextCursor'])
                expect(overview.nextCursor).toBeNull()
                const firstPage = await operation(first, 'get-overview', { limit: 2 })
                expect(firstPage.body.hosts).toHaveLength(2)
                expect(firstPage.body.nextCursor).toMatch(/^[A-Za-z0-9_-]{40,200}$/u)
                expect(firstPage.body.nextCursor).not.toContain('host')
                const secondPage = await operation(first, 'get-overview', {
                    limit: 2,
                    cursor: firstPage.body.nextCursor,
                })
                expect(
                    secondPage.body.hosts.map((host: { hostId: string }) => host.hostId),
                ).toEqual(['host-off'])
                expect(secondPage.body.nextCursor).toBeNull()
                const foreign = await operation(first, 'get-overview', { cursor: 'A'.repeat(60) })
                expect(foreign.status).toBe(400)
                expect(foreign.body).toMatchObject({ code: 'invalidCursor' })
                // Nothing is probed before a host is switched on, and the provider is empty.
                expect(first.core.probes).toEqual([])
                expect(await samples(first)).toEqual([])

                const invalid = await operation(first, 'save-host-policy', {
                    hostId: 'host-app',
                    expectedVersion: null,
                    settings: { domain: 'app.example.net', intervalSeconds: 5 },
                })
                expect(invalid.status).toBe(400)
                expect(invalid.body).toMatchObject({ code: 'invalidRequest', status: 400 })

                for (const id of ['host-app', 'host-down']) {
                    // The engine is frozen until the platform committed the legacy handoff.
                    const saved = await until(async () => {
                        const attempt = await operation(first, 'save-host-policy', {
                            hostId: id,
                            expectedVersion: null,
                            settings: {
                                domain: `${id.slice(5)}.example.net`,
                                enabled: true,
                                intervalSeconds: 30,
                                failureThreshold: 1,
                            },
                        })
                        return attempt.status === 409 && attempt.body.code === 'engineFrozen'
                            ? undefined
                            : attempt
                    })
                    expect(saved.status).toBe(200)
                    expect(saved.body.policy).toMatchObject({ availability: 'not_checked' })
                }
                // The scheduler checks the saved policies without waiting for the next pass.
                const checked = await until(async () => {
                    const found = await samples(first)
                    return found.length === 2 && found.every((sample) => sample.state !== 'unknown')
                        ? found
                        : undefined
                })
                expect(checked).toMatchObject([
                    {
                        serviceId: 'host-app',
                        proxyHostId: 'host-app',
                        state: 'healthy',
                        healthy: true,
                        latencyMs: 12,
                    },
                    {
                        serviceId: 'host-down',
                        proxyHostId: 'host-down',
                        state: 'unhealthy',
                        healthy: false,
                        latencyMs: null,
                    },
                ])
                expect(first.core.probes.flat()).toEqual(
                    expect.arrayContaining([
                        { hostId: 'host-app', domain: 'app.example.net', timeoutMs: 3_000 },
                    ]),
                )
                expect(first.core.probes.every((batch) => batch.length <= 32)).toBe(true)

                // The unreachable host has an open outage, and the history lists its sample.
                const history = await operation(first, 'get-host-history', { hostId: 'host-down' })
                expect(history.status).toBe(200)
                expect(history.body.samples).toMatchObject([
                    {
                        status: 'unhealthy',
                        code: 'upstream_unreachable',
                        durationMs: 7,
                        httpStatus: null,
                    },
                ])
                expect(history.body.outages).toMatchObject([
                    { failureCode: 'upstream_unreachable', closedReason: null },
                ])
                const policy = await operation(first, 'get-host-policy', { hostId: 'host-down' })
                expect(policy.body.policy).toMatchObject({
                    state: 'unhealthy',
                    availability: 'unhealthy',
                    lastCode: 'upstream_unreachable',
                })
                const limited = await samples(first, 1)
                expect(limited).toHaveLength(1)
                const bad = await first.callProvider({
                    profile: 'monitoring',
                    payload: { limit: 0 },
                })
                expect(bad.status).toBe(400)
                const ready = await (await first.fetchApp('ready')).json()
                expect(ready).toMatchObject({
                    providers: [{ id: 'monitoring', profile: 'monitoring', version: '1.0.0' }],
                })
            } finally {
                await first.stop()
            }

            // A restart keeps policies, state and history, and starts no second outage.
            const restarted = await startDevRuntime({
                ...options,
                generation: 2,
                launcher: 'candidate',
            })
            try {
                const kept = await samples(restarted)
                expect(kept.map(({ serviceId, state }) => [serviceId, state])).toEqual([
                    ['host-app', 'healthy'],
                    ['host-down', 'unhealthy'],
                ])
                const history = await operation(restarted, 'get-host-history', {
                    hostId: 'host-down',
                })
                expect(history.body.outages).toHaveLength(1)
                const policy = await operation(restarted, 'get-host-policy', { hostId: 'host-app' })
                expect(policy.body.policy.settings).toMatchObject({
                    enabled: true,
                    intervalSeconds: 30,
                })
            } finally {
                await restarted.stop()
            }
        } finally {
            await dropDevDatabase(adminUrl, databaseName)
            await rm(dataDirectory, { recursive: true, force: true })
        }
    },
    40_000,
)
