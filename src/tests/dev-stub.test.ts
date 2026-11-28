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
import { abortKey, createPlatformPorts } from '../server/monitoring/platform.ts'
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
                        versions: { appProtocol: '1.1.0', platformApi: '1.1.0', uiBridge: '1.1.0' },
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

/** A stub platform at the protocol the installation negotiated, with typed ports on top. */
async function withHandoffStub(
    platformApi: string,
    run: (handoff: {
        ports: ReturnType<typeof createPlatformPorts>
        client: ReturnType<typeof createPlatformClient>
        state: ReturnType<typeof createDevPlatformState>
    }) => Promise<void>,
    options?: Parameters<typeof createDevPlatformState>[0],
) {
    const directory = await mkdtemp('/tmp/rentnerproxy-stub-')
    const credential = randomBytes(32).toString('base64url')
    const state = createDevPlatformState(options)
    const core = startDevCore({
        socket: join(directory, 'core.sock'),
        credential,
        state,
        context: parseProtocolDocument('PlatformContext', {
            appId: app.id,
            installationId: 'monitoring-fixture',
            generation: 1,
            runtimeProfile: app.requires.runtimeProfile,
            versions: { appProtocol: platformApi, platformApi, uiBridge: platformApi },
            capabilities: [],
        }),
    })
    try {
        const client = createPlatformClient({
            coreSocket: join(directory, 'core.sock'),
            coreAuthorization: 'Bearer ' + credential,
            installationId: 'monitoring-fixture',
            generation: 1,
        })
        await run({ ports: createPlatformPorts(client), client, state })
    } finally {
        await core.stop()
        await rm(directory, { recursive: true, force: true })
    }
}

linuxTest('The stub sends offered and refused only to an app that negotiated 1.1.0', async () => {
    await withHandoffStub('1.0.0', async ({ ports, state }) => {
        const signal = AbortSignal.timeout(5_000)
        const plain = await ports.getHandoff(signal)
        expect(plain).toMatchObject({ state: 'platform' })
        expect(plain).not.toHaveProperty('offered')
        expect(plain).not.toHaveProperty('refused')
        const begun = await ports.beginHandoff(signal)
        expect(begun).not.toHaveProperty('offered')
        expect(begun).not.toHaveProperty('refused')
        expect(state.handoff.owner).toBe('exported')
    })
    await withHandoffStub(
        '1.1.0',
        async ({ ports }) => {
            const signal = AbortSignal.timeout(5_000)
            expect(await ports.getHandoff(signal)).toMatchObject({
                domain: 'monitoring',
                state: 'platform',
                offered: false,
                refused: null,
            })
        },
        { offered: false },
    )
    await withHandoffStub('1.1.0', async ({ ports }) => {
        const signal = AbortSignal.timeout(5_000)
        expect(await ports.getHandoff(signal)).toMatchObject({ offered: true, refused: null })
        expect(await ports.beginHandoff(signal)).toMatchObject({
            state: 'exported',
            offered: true,
            refused: null,
        })
    })
})

linuxTest('The stub aborts like the platform: before the commit, for its own digest', async () => {
    await withHandoffStub('1.1.0', async ({ ports, client, state }) => {
        const signal = AbortSignal.timeout(5_000)
        const { digest } = state.handoff
        // Without a handoff there is nothing to undo, and nothing is recorded.
        await ports.abortHandoff('1'.repeat(64), 'other', undefined, signal)
        expect(state.handoff.aborts).toEqual([])
        expect(await ports.getHandoff(signal)).toMatchObject({ refused: null })

        await ports.beginHandoff(signal)
        // Another digest changes nothing.
        await expect(
            ports.abortHandoff('0'.repeat(64), 'other', undefined, signal),
        ).rejects.toMatchObject({ problem: { status: 409, code: 'conflict' } })
        expect(state.handoff.owner).toBe('exported')

        await ports.abortHandoff(digest, 'invalidExport', 'Part 3 row 2: invalid domain', signal)
        expect(state.handoff.owner).toBe('platform')
        expect(state.handoff.aborts).toEqual([
            { digest, reason: 'invalidExport', detail: 'Part 3 row 2: invalid domain' },
        ])
        const status = await ports.getHandoff(signal)
        expect(status).toMatchObject({
            state: 'platform',
            offered: true,
            refused: { reason: 'invalidExport' },
        })
        // The same key with another reason conflicts.
        await expect(
            client.call('abortLegacyHandoff', {
                pathParameter: 'monitoring',
                idempotencyKey: abortKey(digest),
                body: { digest, reason: 'importFailed' },
            }),
        ).rejects.toMatchObject({ problem: { status: 409, code: 'idempotencyConflict' } })

        // A begin keeps the refusal that preceded the export; a commit clears it. A committed
        // handoff cannot be aborted.
        await ports.beginHandoff(signal)
        expect(await ports.getHandoff(signal)).toMatchObject({
            refused: { reason: 'invalidExport' },
        })
        await ports.commitHandoff(digest, signal)
        expect(await ports.getHandoff(signal)).toMatchObject({ state: 'committed', refused: null })
        await expect(
            ports.abortHandoff('2'.repeat(64), 'other', undefined, signal),
        ).rejects.toMatchObject({ problem: { status: 409, code: 'handoffCommitted' } })
    })
})
