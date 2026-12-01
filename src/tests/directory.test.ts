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

function setup(
    pages: ListedHost[][],
    options: {
        failAt?: number
        beforeListing?: (attempt: number, signal: AbortSignal) => Promise<void>
    } = {},
) {
    const clock = { now: 1_000_000 }
    const cache = new Map<string, ListedHost>()
    const calls = {
        listings: 0,
        upserts: [] as { count: number; stamp: number }[],
        missing: [] as number[],
    }
    const ports: Pick<PlatformPorts, 'listHosts'> = {
        async *listHosts(signal) {
            calls.listings += 1
            await options.beforeListing?.(calls.listings, signal)
            for (const [index, page] of pages.entries()) {
                if (index === options.failAt) throw new Error('platform unavailable')
                signal.throwIfAborted()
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
    const { directory, calls, signal } = setup([[host('a')], [host('b')]], { failAt: 1 })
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

test('Aborting the first waiter leaves the shared listing running for another waiter', async () => {
    const controller = new AbortController()
    const { promise, resolve } = Promise.withResolvers<void>()
    const { directory, calls, signal } = setup([[host('a')]], {
        async beforeListing(_, shared) {
            await promise
            shared.throwIfAborted()
        },
    })
    const first = directory.refresh(controller.signal)
    const second = directory.find('a', signal)
    controller.abort()

    try {
        await expect(first).rejects.toBe(controller.signal.reason)
        expect(calls.upserts).toEqual([])
    } finally {
        resolve()
    }
    expect(await second).toEqual(host('a'))
    expect(calls.listings).toBe(1)
})

test('The directory stops its shared listing on shutdown', async () => {
    const listingStarted = Promise.withResolvers<void>()
    const { directory, calls, signal } = setup([[host('a')]], {
        async beforeListing(_, shared) {
            const stopped = Promise.withResolvers<void>()
            shared.addEventListener('abort', () => stopped.resolve(), { once: true })
            listingStarted.resolve()
            await stopped.promise
        },
    })
    const refresh = directory.refresh(signal).catch((error: unknown) => error)
    await listingStarted.promise
    await directory.stop()
    expect(await refresh).toMatchObject({ name: 'AbortError' })
    await expect(directory.refresh(signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls.missing).toEqual([])
    expect(calls.listings).toBe(1)
})

test('A failed listing does not defer a lookup for an uncached host', async () => {
    const { directory, calls, signal } = setup([[host('a')]], {
        async beforeListing(attempt) {
            if (attempt === 1) throw new Error('platform unavailable')
        },
    })
    await expect(directory.find('a', signal)).rejects.toThrow('platform unavailable')
    expect(await directory.find('a', signal)).toEqual(host('a'))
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
