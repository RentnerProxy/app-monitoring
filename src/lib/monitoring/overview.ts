import { isRecord } from '@/lib/guards.ts'

import { isAccessDenied } from './feedback.ts'

import type { OverviewHost, OverviewPage, OverviewSummary } from './Types/views.types.ts'
import { isAvailability } from './responses.ts'

const nullableNumber = (value: unknown) => (typeof value === 'number' ? value : null)

/**
 * Count the hosts the platform let through. A host is monitored when its policy is on; a monitored
 * host is healthy, unhealthy or stale by its availability, and unknown otherwise.
 */
export function summarize(hosts: readonly OverviewHost[]): OverviewSummary {
    const summary = {
        hosts: hosts.length,
        monitored: 0,
        healthy: 0,
        unhealthy: 0,
        unknown: 0,
        stale: 0,
    }
    for (const host of hosts) {
        if (!host.monitored) continue
        summary.monitored += 1
        if (
            host.availability === 'healthy' ||
            host.availability === 'unhealthy' ||
            host.availability === 'stale'
        ) {
            summary[host.availability] += 1
        } else {
            summary.unknown += 1
        }
    }
    return summary
}

/** The user lost `monitoring-read` while the pages were read: nothing more is requested. */
export class ReadRevokedError extends Error {
    constructor() {
        super('Read access was revoked')
        this.name = 'ReadRevokedError'
    }
}

/**
 * Read every page of `get-overview`, at most `maxPages`. Before each page it asks whether the
 * user may still read: a key update does not change the session, so a running read must stop by
 * itself. A cursor the app no longer accepts, for example after a restart, starts over once.
 */
export async function readOverviewPages({
    call,
    canRead,
    pageLimit,
    maxPages,
}: {
    call: (payload: Record<string, unknown>) => Promise<unknown>
    canRead: () => boolean
    pageLimit: number
    maxPages: number
}): Promise<OverviewHost[]> {
    let hosts: OverviewHost[] = []
    let cursor: string | undefined
    let restarted = false
    for (let page = 0; page < maxPages; page += 1) {
        if (!canRead()) throw new ReadRevokedError()
        let result
        try {
            result = readOverviewPage(
                await call({ limit: pageLimit, ...(cursor !== undefined && { cursor }) }),
            )
            if (!result) throw new Error('Unexpected overview')
        } catch (error) {
            if (cursor === undefined || restarted || isAccessDenied(error)) throw error
            restarted = true
            hosts = []
            cursor = undefined
            page = -1
            continue
        }
        hosts.push(...result.hosts)
        if (result.nextCursor === null) return hosts
        cursor = result.nextCursor
    }
    // More pages than the page limit: show what was read.
    return hosts
}

/** Read the result of `get-overview`; anything that does not match is no page. */
export function readOverviewPage(value: unknown): OverviewPage | undefined {
    if (!isRecord(value) || !Array.isArray(value.hosts)) return
    const hosts: OverviewHost[] = []
    for (const entry of value.hosts) {
        if (
            !isRecord(entry) ||
            typeof entry.hostId !== 'string' ||
            typeof entry.hostname !== 'string' ||
            typeof entry.monitored !== 'boolean' ||
            !isAvailability(entry.availability)
        ) {
            return
        }
        hosts.push({
            hostId: entry.hostId,
            hostname: entry.hostname,
            monitored: entry.monitored,
            availability: entry.availability,
            lastCheckedAt: typeof entry.lastCheckedAt === 'string' ? entry.lastCheckedAt : null,
            lastDurationMs: nullableNumber(entry.lastDurationMs),
            lastHttpStatus: nullableNumber(entry.lastHttpStatus),
        })
    }
    return {
        hosts,
        nextCursor: typeof value.nextCursor === 'string' ? value.nextCursor : null,
    }
}
