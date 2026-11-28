import { expect, test } from 'bun:test'

import { createHostDirectory } from '../server/monitoring/directory.ts'
import type { PlatformPorts } from '../server/monitoring/platform.ts'
import type { HostStore, ListedHost } from '../server/monitoring/types.ts'

function host(hostId: string): ListedHost {
    return {
        hostId,
        hostname: `${hostId}.example.net`,
        enabled: true,
        domains: [`${hostId}.example.net`],
        revision: 'r1',
        probeRevision: 'a'.repeat(64),
    }
}

function setup(pages: ListedHost[][], failAt?: number) {
    const clock = { now: 1_000_000 }
    const cache = new Map<string, ListedHost>()
    const calls = {
        listings: 0,
        upserts: [] as { count: number; stamp: number }[],
        missing: [] as number[],
    }
    const ports: Pick<PlatformPorts, 'listHosts'> = {
        async *listHosts() {
            calls.listings += 1
            for (const [index, page] of pages.entries()) {
                if (index === failAt) throw new Error('platform unavailable')
                await Promise.resolve()
                yield page
            }
        },
    }
    const store: HostStore = {
        upsertHosts: async (hosts, stamp) => {
            calls.upserts.push({ count: hosts.length, stamp: stamp.getTime() })
            for (const entry of hosts) cache.set(entry.hostId, entry)
        },
        markMissing: async (stamp) => {
            calls.missing.push(stamp.getTime())
        },
        readHost: async (hostId) => cache.get(hostId) ?? null,
    }
    const directory = createHostDirectory(ports, store, () => clock.now)
    return { directory, calls, clock, cache, signal: new AbortController().signal }
}

test('Every page of a listing is stored with the start of the pass, then the missing hosts are marked', async () => {
    const { directory, calls, signal } = setup([[host('a'), host('b')], [host('c')]])
    await directory.refresh(signal)
    expect(calls.upserts).toEqual([
        { count: 2, stamp: 1_000_000 },
        { count: 1, stamp: 1_000_000 },
    ])
    // Hosts are missing only after a complete pass, judged by the same stamp.
    expect(calls.missing).toEqual([1_000_000])
})

test('A failed listing marks nothing as missing', async () => {
    const { directory, calls, signal } = setup([[host('a')], [host('b')]], 1)
    await expect(directory.refresh(signal)).rejects.toThrow('platform unavailable')
    expect(calls.upserts).toHaveLength(1)
    expect(calls.missing).toEqual([])
})

test('Concurrent refreshes share one listing', async () => {
    const { directory, calls, signal } = setup([[host('a')]])
    await Promise.all([
        directory.refresh(signal),
        directory.refresh(signal),
        directory.refresh(signal),
    ])
    expect(calls.listings).toBe(1)
    await directory.refresh(signal)
    expect(calls.listings).toBe(2)
})

test('A known host is found without listing, an unknown one after one listing', async () => {
    const { directory, calls, signal, cache } = setup([[host('a')]])
    cache.set('known', host('known'))
    expect((await directory.find('known', signal))?.hostId).toBe('known')
    expect(calls.listings).toBe(0)
    expect((await directory.find('a', signal))?.hostId).toBe('a')
    expect(calls.listings).toBe(1)
})

test('Unknown host IDs cannot make the app list the hosts more than every five seconds', async () => {
    const { directory, calls, signal, clock } = setup([[host('a')]])
    expect(await directory.find('nope', signal)).toBeNull()
    expect(calls.listings).toBe(1)
    for (let attempt = 0; attempt < 5; attempt += 1) {
        clock.now += 500
        expect(await directory.find(`nope-${attempt}`, signal)).toBeNull()
    }
    expect(calls.listings).toBe(1)
    clock.now += 5_000
    expect(await directory.find('nope', signal)).toBeNull()
    expect(calls.listings).toBe(2)
})
