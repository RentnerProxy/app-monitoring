import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { parseProtocolDocument } from '@rentnerproxy/app-contracts'

import app from '../../app.config.json'
import { startDevCore } from '../../scripts/dev/core.ts'
import { buildMonitoringExport } from '../../scripts/dev/monitoring-export.ts'
import {
    beginHandoff,
    createDevPlatformState,
    readHandoffPart,
    replaceHandoffExport,
} from '../../scripts/dev/platform-state.ts'
import { createPlatformClient, newIdempotencyKey } from '../server/platform-client.ts'
import { exportRows } from './support/handoff.ts'

const linuxTest = test.skipIf(process.platform !== 'linux')

test('Rows per part must be a positive safe integer, and one row per part is valid', () => {
    const rows = exportRows()
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
        expect(() => buildMonitoringExport(rows, invalid)).toThrow(RangeError)
    }
    // The default and one row per part are valid: three policies are three parts.
    expect(buildMonitoringExport(rows).length).toBe(5)
    expect(
        buildMonitoringExport(rows, 1).filter((part) => (part as any).kind === 'policies'),
    ).toHaveLength(3)
})

test('The export the platform captured does not change when the caller changes its rows', () => {
    for (const how of ['create', 'replace'] as const) {
        const rows = exportRows()
        const state = createDevPlatformState(how === 'create' ? { rows } : {})
        if (how === 'replace') replaceHandoffExport(state, { rows })
        const { digest } = state.handoff
        beginHandoff(state)
        const before = JSON.stringify(readHandoffPart(state, digest, 1))
        // The caller's rows and parts are changed after the export was fixed.
        rows.policies![0]![2] = 'changed.example.net'
        rows.policies!.push(rows.policies![1]!)
        expect(JSON.stringify(readHandoffPart(state, digest, 1))).toBe(before)
        expect(state.handoff.parts).toHaveLength(buildMonitoringExport(exportRows()).length)
    }
    const parts = buildMonitoringExport(exportRows())
    const state = createDevPlatformState({ parts })
    ;((parts[1] as any).rows[0] as unknown[])[2] = 'changed.example.net'
    expect(JSON.stringify(state.handoff.parts)).not.toContain('changed.example.net')
})

linuxTest(
    'A durable operation and its receipt stay together when the app restarts against the same state',
    async () => {
        const state = createDevPlatformState()
        const grants = [{ id: 'proxy.hosts.manage-owned.v1', scope: 'ownedProxyHosts' }]
        const upsert = {
            action: 'upsert',
            hostId: 'host-1',
            expectedRevision: null,
            hostname: 'app.example.net',
            upstream: { scheme: 'https', address: '192.0.2.1', port: 8443 },
        } as const
        const idempotencyKey = newIdempotencyKey()
        const directory = await mkdtemp('/tmp/rentnerproxy-stub-')
        try {
            async function connect(name: string) {
                const socket = join(directory, name + '.sock')
                const credential = randomBytes(32).toString('base64url')
                const core = startDevCore({
                    socket,
                    credential,
                    state,
                    context: parseProtocolDocument('PlatformContext', {
                        appId: app.id,
                        installationId: 'monitoring-fixture',
                        generation: 1,
                        runtimeProfile: app.requires.runtimeProfile,
                        versions: { appProtocol: '1.0.0', platformApi: '1.0.0', uiBridge: '1.0.0' },
                        capabilities: grants,
                    }),
                })
                const client = createPlatformClient({
                    coreSocket: socket,
                    coreAuthorization: 'Bearer ' + credential,
                    installationId: 'monitoring-fixture',
                    generation: 1,
                })
                return { core, client }
            }
            const first = await connect('first')
            await first.client.call('updateOwnedProxyHost', { idempotencyKey, body: upsert })
            await first.core.stop()

            // The retry after the restart gets an operation the new process knows.
            const second = await connect('second')
            try {
                const retried = await second.client.call('updateOwnedProxyHost', {
                    idempotencyKey,
                    body: upsert,
                })
                const operation = await second.client.call('getOperation', {
                    pathParameter: retried.id,
                })
                expect(operation.id).toBe(retried.id)
            } finally {
                await second.core.stop()
            }
        } finally {
            await rm(directory, { recursive: true, force: true })
        }
    },
)
