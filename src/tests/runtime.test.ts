import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import app from '../../app.config.json'
import { negotiatedVersions, startDevRuntime } from '../../scripts/dev/runtime.ts'

test.skipIf(process.platform !== 'linux')(
    'Monitoring uses scoped v1 IPC and restarts cleanly',
    async () => {
        const dataDirectory = await mkdtemp(join(tmpdir(), 'monitoring-runtime-test-'))
        const executable = process.env.MONITORING_APP_EXECUTABLE
        const options = { dataDirectory, ...(executable && { executable }) }

        try {
            await expect(startDevRuntime({ ...options, rejectContext: true })).rejects.toThrow(
                'Monitoring app exited before readiness',
            )
            const first = await startDevRuntime(options)
            try {
                expect(first.contextCalls()).toBe(1)
                const context = await first.fetchCore()
                expect(context.status).toBe(200)
                expect(await context.json()).toStrictEqual({
                    appId: app.id,
                    installationId: first.installationId,
                    generation: first.generation,
                    runtimeProfile: app.requires.runtimeProfile,
                    versions: { appProtocol: '1.1.0', platformApi: '1.1.0', uiBridge: '1.3.0' },
                    capabilities: app.capabilities,
                })
                const deniedContext = await first.fetchCore({ credential: 'a'.repeat(43) })
                expect(deniedContext.status).toBe(401)
                expect(await deniedContext.json()).toMatchObject({
                    status: 401,
                    code: 'appCredentialRejected',
                })
                expect(first.contextCalls()).toBe(2)
                const health = await first.fetchApp('health')
                expect(health.status).toBe(200)
                expect(await health.json()).toStrictEqual({ healthy: true })
                const ready = await first.fetchApp('ready')
                expect(ready.status).toBe(200)
                expect(await ready.json()).toStrictEqual({
                    ready: true,
                    protocolVersion: '1.1.0',
                    dataVersion: app.data.targetVersion,
                    providers: [{ id: 'monitoring', profile: 'monitoring', version: '1.0.0' }],
                })
                // Without a database, as in the packaging checks, the app is ready but does no work.
                const unavailable = await first.callOperation('get-overview', {})
                expect(unavailable.status).toBe(503)
                expect(await unavailable.json()).toMatchObject({ code: 'unavailable' })
                const provider = await first.callProvider({
                    profile: 'monitoring',
                    payload: { limit: 10 },
                })
                expect(provider.status).toBe(503)
                const unknown = await first.callOperation('unknown-operation', {})
                expect(unknown.status).toBe(404)
                expect(await unknown.json()).toMatchObject({ code: 'notFound', status: 404 })
            } finally {
                await first.stop()
            }

            const restarted = await startDevRuntime({
                ...options,
                generation: 2,
                launcher: 'candidate',
            })
            try {
                expect(restarted.contextCalls()).toBe(1)
                const staleScope = { generation: 1 }
                const staleContext = await restarted.fetchCore(staleScope)
                expect(staleContext.status).toBe(403)
                expect(await staleContext.json()).toMatchObject({
                    status: 403,
                    code: 'installationContextRejected',
                })
                const staleCall = await restarted.callOperation(
                    'unknown-operation',
                    {},
                    'stale-call',
                    staleScope,
                )
                expect(staleCall.status).toBe(403)
                expect(await staleCall.json()).toMatchObject({ code: 'scopeDenied', status: 403 })
            } finally {
                await restarted.stop()
            }
        } finally {
            await rm(dataDirectory, { recursive: true, force: true })
        }
    },
    15_000,
)

test.skipIf(process.platform !== 'linux')(
    'The backend refuses a bootstrap that tells it a protocol version it did not negotiate',
    async () => {
        const dataDirectory = await mkdtemp(join(tmpdir(), 'monitoring-runtime-test-'))
        const executable = process.env.MONITORING_APP_EXECUTABLE
        const options = { dataDirectory, ...(executable && { executable }) }
        try {
            const old = { appProtocol: '1.0.0', platformApi: '1.0.0', uiBridge: '1.0.0' }
            await expect(startDevRuntime({ ...options, versions: old })).rejects.toThrow(
                'Monitoring app exited before readiness',
            )
            const mixed = { ...negotiatedVersions, platformApi: '1.0.0' }
            await expect(startDevRuntime({ ...options, versions: mixed })).rejects.toThrow(
                'Monitoring app exited before readiness',
            )
            // The negotiated versions are accepted, and readiness reports exactly 1.1.0.
            const runtime = await startDevRuntime(options)
            try {
                const ready = await (await runtime.fetchApp('ready')).json()
                expect(ready).toMatchObject({ protocolVersion: '1.1.0' })
            } finally {
                await runtime.stop()
            }
        } finally {
            await rm(dataDirectory, { recursive: true, force: true })
        }
    },
    30_000,
)
