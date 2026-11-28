import type { PlatformPorts } from './platform.ts'
import type { HostStore, ListedHost } from './types.ts'

/** Keep the cache of listed hosts current, and read it. */
export interface HostDirectory {
    /** List every host the grant covers into the cache. Concurrent calls share one listing. */
    refresh(signal: AbortSignal): Promise<void>
    /** The host from the cache, or after one listing when the cache does not know it yet. */
    find(hostId: string, signal: AbortSignal): Promise<ListedHost | null>
}

/** Listings of operations are at most this often, so unknown IDs cannot flood the platform. */
const minimumRelistMs = 5_000

export function createHostDirectory(
    ports: Pick<PlatformPorts, 'listHosts'>,
    store: HostStore,
    now: () => number = Date.now,
): HostDirectory {
    let running: Promise<void> | undefined
    let lastFinished = Number.NEGATIVE_INFINITY

    async function run(signal: AbortSignal) {
        const stamp = new Date(now())
        for await (const page of ports.listHosts(signal)) {
            await store.upsertHosts(page, stamp)
        }
        // Only a complete pass shows which hosts are gone.
        await store.markMissing(stamp)
    }

    function refresh(signal: AbortSignal) {
        running ??= run(signal).finally(() => {
            running = undefined
            lastFinished = now()
        })
        return running
    }

    return {
        refresh,
        async find(hostId, signal) {
            const cached = await store.readHost(hostId)
            if (cached || now() - lastFinished < minimumRelistMs) return cached
            await refresh(signal)
            return store.readHost(hostId)
        },
    }
}
