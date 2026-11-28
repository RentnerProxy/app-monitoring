import type { ProtocolDocument } from '@rentnerproxy/app-contracts'

import type { ProbeOutcome } from '@/lib/monitoring/classify.ts'

import type { PlatformClient } from '../platform-client.ts'
import type { ListedHost } from './types.ts'

/** One upstream to probe. The domain is one the host listed, and not a wildcard. */
export interface ProbeTarget {
    hostId: string
    domain: string
    timeoutMs: number
}

/** The built-in feature domain this app takes over. It equals the provider profile. */
export const handoffDomain = 'monitoring'

/** Why the app refuses an export, as the platform records it for administrators. */
export type AbortReason = ProtocolDocument<'LegacyHandoffAbort'>['reason']

/**
 * Who owns built-in monitoring, as the active generation of this installation sees it. The
 * platform sends `offered` and `refused` to an app that negotiated platform API 1.1.0, which this
 * app requires; a status without them reads as offered, so that begin decides.
 */
export type HandoffStatus = (
    | { state: 'platform' }
    | { state: 'exported'; digest: string; partCount: number }
    | { state: 'committed'; digest: string }
) & {
    /** Whether begin can export: false while the platform has no source for the domain. */
    offered?: boolean | undefined
    /** The last abort of this installation, or null when it never aborted. */
    refused?: { reason: AbortReason; at: string } | null | undefined
}

/** What an app asserts about one of its incidents. */
export type IncidentChange = ProtocolDocument<'AppIncidentChange'>

/** The platform calls monitoring makes, behind the typed client. */
export interface PlatformPorts {
    /** The hosts the grant covers, one page per element. */
    listHosts(signal: AbortSignal): AsyncGenerator<ListedHost[]>
    /** One result for every target, in request order. */
    probe(targets: readonly ProbeTarget[], signal: AbortSignal): Promise<ProbeOutcome[]>
    /** Who owns built-in monitoring now. */
    getHandoff(signal: AbortSignal): Promise<HandoffStatus>
    /**
     * Fence the built-in writers and fix the export. Repeating it returns the same export while it
     * is open and `committed` afterwards, so the idempotency key never changes.
     */
    beginHandoff(signal: AbortSignal): Promise<Exclude<HandoffStatus, { state: 'platform' }>>
    /**
     * Refuse the uncommitted export of this digest and give the domain back, so that built-in
     * monitoring resumes. The key is stable per digest, so a retry repeats the same abort. The
     * platform answers 409 `handoffCommitted` for a committed handoff and 409 `conflict` for
     * another digest.
     */
    abortHandoff(
        digest: string,
        reason: AbortReason,
        detail: string | undefined,
        signal: AbortSignal,
    ): Promise<void>
    /** One part of the export the digest names. The part is validated by the importer. */
    readHandoffPart(digest: string, sequence: number, signal: AbortSignal): Promise<unknown>
    /** Transfer ownership once every part is imported durably. */
    commitHandoff(digest: string, signal: AbortSignal): Promise<void>
    /** Assert the current state of one app incident. The same key replays the same change. */
    setIncident(
        incidentKey: string,
        idempotencyKey: string,
        change: IncidentChange,
        signal: AbortSignal,
    ): Promise<void>
}

const pageLimit = 100
/** Far more pages than an installation sized for 1,000 hosts needs. */
const maxPages = 50
/** The begin request repeats under one key: the platform binds it to the domain alone. */
const beginKey = 'monitoring-handoff-begin'

/** A platform answer that does not match the request. */
export class PlatformShapeError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'PlatformShapeError'
    }
}

/** The commit key follows the digest: the platform binds a key to the digest it commits. */
export function commitKey(digest: string) {
    return `monitoring-handoff-commit-${digest.slice(0, 32)}`
}

/** The abort key follows the digest: the platform binds a key to the digest and the reason. */
export function abortKey(digest: string) {
    return `monitoring-handoff-abort-${digest.slice(0, 32)}`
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

        getHandoff(signal) {
            return client.call('getLegacyHandoff', { pathParameter: handoffDomain, signal })
        },

        async beginHandoff(signal) {
            const status = await client.call('beginLegacyHandoff', {
                pathParameter: handoffDomain,
                idempotencyKey: beginKey,
                signal,
            })
            return status
        },

        async readHandoffPart(digest, sequence, signal) {
            const result = await client.call('readLegacyHandoffPart', {
                pathParameter: handoffDomain,
                body: { digest, sequence },
                signal,
            })
            if (result.sequence !== sequence) {
                throw new PlatformShapeError('The handoff part is not the one requested')
            }
            return result.part
        },

        async commitHandoff(digest, signal) {
            const result = await client.call('commitLegacyHandoff', {
                pathParameter: handoffDomain,
                idempotencyKey: commitKey(digest),
                body: { digest },
                signal,
            })
            if (result.state !== 'committed' || result.digest !== digest) {
                throw new PlatformShapeError('The platform did not commit the export')
            }
        },

        async abortHandoff(digest, reason, detail, signal) {
            const result = await client.call('abortLegacyHandoff', {
                pathParameter: handoffDomain,
                idempotencyKey: abortKey(digest),
                body: { digest, reason, ...(detail !== undefined && { detail }) },
                signal,
            })
            if (result.state !== 'platform') {
                throw new PlatformShapeError('The platform did not return the domain')
            }
        },

        async setIncident(incidentKey, idempotencyKey, change, signal) {
            await client.call('setIncident', {
                pathParameter: incidentKey,
                idempotencyKey,
                body: change,
                signal,
            })
        },
    }
}
