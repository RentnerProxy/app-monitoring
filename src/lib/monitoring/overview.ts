import { isRecord } from '@/lib/guards.ts'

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
