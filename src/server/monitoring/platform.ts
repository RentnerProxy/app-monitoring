import type { ProbeOutcome } from '@/lib/monitoring/classify.ts'

import type { PlatformClient } from '../platform-client.ts'
import type { ListedHost } from './types.ts'

/** One upstream to probe. The domain is one the host listed, and not a wildcard. */
export interface ProbeTarget {
    hostId: string
    domain: string
    timeoutMs: number
}

/** The platform calls monitoring makes, behind the typed client. */
export interface PlatformPorts {
    /** The hosts the grant covers, one page per element. */
    listHosts(signal: AbortSignal): AsyncGenerator<ListedHost[]>
    /** One result for every target, in request order. */
    probe(targets: readonly ProbeTarget[], signal: AbortSignal): Promise<ProbeOutcome[]>
}

const pageLimit = 100
/** Far more pages than an installation sized for 1,000 hosts needs. */
const maxPages = 50

/** A platform answer that does not match the request. */
export class PlatformShapeError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'PlatformShapeError'
    }
}

export function createPlatformPorts(client: PlatformClient): PlatformPorts {
    return {
        async *listHosts(signal) {
            let cursor: string | undefined
            for (let page = 0; page < maxPages; page += 1) {
                const result = await client.call('listProxyHosts', {
                    body: { limit: pageLimit, ...(cursor !== undefined && { cursor }) },
                    signal,
                })
                yield result.hosts.map((host): ListedHost => ({
                    hostId: host.id,
                    hostname: host.hostname,
                    // A platform without probe.v2 lists neither: such a host is not probed.
                    enabled: host.enabled === true,
                    domains: host.domains ?? [],
                    revision: host.revision,
                    probeRevision: host.probeRevision ?? null,
                }))
                if (result.nextCursor === undefined) return
                cursor = result.nextCursor
            }
            throw new PlatformShapeError('The proxy host listing does not end')
        },

        async probe(targets, signal) {
            const { results } = await client.call('probeUpstreams', {
                body: { probes: targets.map((target) => ({ ...target })) },
                signal,
            })
            if (results.length !== targets.length) {
                throw new PlatformShapeError('The probe results do not match the probes')
            }
            return results
        },
    }
}
