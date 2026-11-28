import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { ContractError, parseProtocolDocument } from '@rentnerproxy/app-contracts'

import app from '../../app.config.json'
import { startDevCore, type DevHost } from '../../scripts/dev/core.ts'
import { createPlatformClient, PlatformApiError } from '../server/platform-client.ts'
import { createPlatformPorts } from '../server/monitoring/platform.ts'

const linuxTest = test.skipIf(process.platform !== 'linux')

async function withPorts(
    hosts: readonly DevHost[],
    capabilities: typeof app.capabilities,
    run: (
        ports: ReturnType<typeof createPlatformPorts>,
        core: ReturnType<typeof startDevCore>,
    ) => Promise<void>,
) {
    const directory = await mkdtemp('/tmp/rentnerproxy-ports-')
    const credential = randomBytes(32).toString('base64url')
    const core = startDevCore({
        socket: join(directory, 'core.sock'),
        credential,
        hosts,
        context: parseProtocolDocument('PlatformContext', {
            appId: app.id,
            installationId: 'monitoring-fixture',
            generation: 1,
            runtimeProfile: app.requires.runtimeProfile,
            versions: { appProtocol: '1.0.0', platformApi: '1.0.0', uiBridge: '1.0.0' },
            capabilities,
        }),
    })
    try {
        const client = createPlatformClient({
            coreSocket: join(directory, 'core.sock'),
            coreAuthorization: 'Bearer ' + credential,
            installationId: 'monitoring-fixture',
            generation: 1,
        })
        await run(createPlatformPorts(client), core)
    } finally {
        await core.stop()
        await rm(directory, { recursive: true, force: true })
    }
}

linuxTest('Hosts are listed page by page, with the fields monitoring needs', async () => {
    const hosts: DevHost[] = Array.from({ length: 250 }, (_, index) => ({
        id: `host-${String(index).padStart(3, '0')}`,
        hostname: `h${index}.example.net`,
        domains: [`h${index}.example.net`, `*.h${index}.example.net`],
        enabled: index % 2 === 0,
        revision: 'r7',
        probeRevision: 'b'.repeat(64),
    }))
    await withPorts(hosts, app.capabilities, async (ports) => {
        const pages: number[] = []
        const listed = []
        for await (const page of ports.listHosts(AbortSignal.timeout(5_000))) {
            pages.push(page.length)
            listed.push(...page)
        }
        expect(pages).toEqual([100, 100, 50])
        expect(listed).toHaveLength(250)
        expect(listed[0]).toEqual({
            hostId: 'host-000',
            hostname: 'h0.example.net',
            enabled: true,
            domains: ['h0.example.net', '*.h0.example.net'],
            revision: 'r7',
            probeRevision: 'b'.repeat(64),
        })
        expect(listed[1]?.enabled).toBe(false)
    })
})

linuxTest('Listing needs the read grant, and a missing grant is a platform error', async () => {
    await withPorts([], [], async (ports) => {
        const read = async () => {
            for await (const page of ports.listHosts(AbortSignal.timeout(5_000))) void page
        }
        const error = await read().catch((reason: unknown) => reason)
        expect(error).toBeInstanceOf(PlatformApiError)
        expect(error).toMatchObject({ problem: { status: 403, code: 'scopeDenied' } })
        expect((error as PlatformApiError).staleGeneration).toBe(false)
    })
})

linuxTest('Probes go out as one batch and every result comes back in request order', async () => {
    const hosts: DevHost[] = [
        { id: 'host-a', hostname: 'a.example.net' },
        { id: 'host-b', hostname: 'b.example.net', enabled: false },
    ]
    await withPorts(hosts, app.capabilities, async (ports, core) => {
        const results = await ports.probe(
            [
                { hostId: 'host-a', domain: 'a.example.net', timeoutMs: 3_000 },
                { hostId: 'host-b', domain: 'b.example.net', timeoutMs: 3_000 },
                { hostId: 'host-c', domain: 'c.example.net', timeoutMs: 8_000 },
                { hostId: 'host-a2', domain: 'a.example.net', timeoutMs: 1_000 },
            ],
            AbortSignal.timeout(5_000),
        )
        expect(results.map(({ outcome, hostId }) => [outcome, hostId])).toEqual([
            ['probed', 'host-a'],
            ['hostDisabled', 'host-b'],
            ['hostRemoved', 'host-c'],
            ['hostRemoved', 'host-a2'],
        ])
        expect(core.probes).toHaveLength(1)
        expect(core.probes[0]?.map(({ timeoutMs }) => timeoutMs)).toEqual([
            3_000, 3_000, 8_000, 1_000,
        ])
    })
})

linuxTest('The SDK client refuses a batch of more than 32 probes or a repeated host', async () => {
    await withPorts(
        [{ id: 'host-a', hostname: 'a.example.net' }],
        app.capabilities,
        async (ports, core) => {
            const target = { hostId: 'host-a', domain: 'a.example.net', timeoutMs: 3_000 }
            const many = Array.from({ length: 33 }, (_, index) => ({
                ...target,
                hostId: `host-${index}`,
            }))
            await expect(ports.probe(many, AbortSignal.timeout(5_000))).rejects.toBeInstanceOf(
                ContractError,
            )
            await expect(
                ports.probe([target, target], AbortSignal.timeout(5_000)),
            ).rejects.toBeInstanceOf(ContractError)
            // The SDK client refuses the request before it is sent.
            expect(core.probes).toEqual([])
        },
    )
})

linuxTest('Probing needs the probe grant', async () => {
    await withPorts(
        [{ id: 'host-a', hostname: 'a.example.net' }],
        [{ id: 'proxy.hosts.read.v1', scope: 'proxyHosts' }] as typeof app.capabilities,
        async (ports) => {
            const error = await ports
                .probe(
                    [{ hostId: 'host-a', domain: 'a.example.net', timeoutMs: 3_000 }],
                    AbortSignal.timeout(5_000),
                )
                .catch((reason: unknown) => reason)
            expect(error).toMatchObject({ problem: { status: 403, code: 'scopeDenied' } })
        },
    )
})
