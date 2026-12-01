import type { PlatformPorts } from './platform.ts'
import type { HostStore, ListedHost } from './types.ts'

/** Keep the cache of listed hosts current, and read it. */
export interface HostDirectory {
    /** List every host the grant covers into the cache. Each caller may stop waiting independently. */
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
): HostDirectory & { stop(): Promise<void> } {
    const controller = new AbortController()
    let running: Promise<void> | undefined
    let lastSucceededAt = Number.NEGATIVE_INFINITY

    async function run() {
        const { signal } = controller
        const stamp = new Date(now())
        for await (const page of ports.listHosts(signal)) {
            signal.throwIfAborted()
            await store.upsertHosts(page, stamp)
        }
        // Only a complete pass shows which hosts are gone.
        signal.throwIfAborted()
        await store.markMissing(stamp)
        lastSucceededAt = now()
    }

    async function refresh(signal: AbortSignal) {
        signal.throwIfAborted()
        controller.signal.throwIfAborted()
        running ??= run().finally(() => {
            running = undefined
        })

        const { promise: aborted, reject } = Promise.withResolvers<never>()
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        try {
            await Promise.race([running, aborted])
        } finally {
            signal.removeEventListener('abort', abort)
        }
    }

    return {
        refresh,
        async find(hostId, signal) {
            signal.throwIfAborted()
            const cached = await store.readHost(hostId)
            signal.throwIfAborted()
            if (cached || now() - lastSucceededAt < minimumRelistMs) return cached
            await refresh(signal)
            const refreshed = await store.readHost(hostId)
            signal.throwIfAborted()
            return refreshed
        },
        async stop() {
            controller.abort()
            await running?.catch(() => undefined)
        },
    }
}
