import { isRecord } from '@/lib/guards.ts'

export type Availability =
    | 'healthy'
    | 'unhealthy'
    | 'unknown'
    | 'stale'
    | 'disabled'
    | 'host_disabled'
    | 'domain_removed'
    | 'not_checked'

export interface OverviewHost {
    hostId: string
    hostname: string
    availability: Availability
    lastCheckedAt: string | null
    lastDurationMs: number | null
    lastHttpStatus: number | null
}

export interface OverviewTotals {
    hosts: number
    monitored: number
    healthy: number
    unhealthy: number
    unknown: number
    stale: number
}

export interface OverviewPage {
    hosts: OverviewHost[]
    nextCursor: string | null
    totals: OverviewTotals
}

const availabilities = new Set<string>([
    'healthy',
    'unhealthy',
    'unknown',
    'stale',
    'disabled',
    'host_disabled',
    'domain_removed',
    'not_checked',
])

const totalNames = ['hosts', 'monitored', 'healthy', 'unhealthy', 'unknown', 'stale'] as const

const nullableNumber = (value: unknown) => (typeof value === 'number' ? value : null)

/** Read the result of `get-overview`; anything that does not match is no page. */
export function readOverviewPage(value: unknown): OverviewPage | undefined {
    if (!isRecord(value) || !Array.isArray(value.hosts) || !isRecord(value.totals)) return
    const { totals } = value
    if (totalNames.some((name) => typeof totals[name] !== 'number')) return
    const hosts: OverviewHost[] = []
    for (const entry of value.hosts) {
        if (
            !isRecord(entry) ||
            typeof entry.hostId !== 'string' ||
            typeof entry.hostname !== 'string' ||
            typeof entry.availability !== 'string' ||
            !availabilities.has(entry.availability)
        ) {
            return
        }
        hosts.push({
            hostId: entry.hostId,
            hostname: entry.hostname,
            availability: entry.availability as Availability,
            lastCheckedAt: typeof entry.lastCheckedAt === 'string' ? entry.lastCheckedAt : null,
            lastDurationMs: nullableNumber(entry.lastDurationMs),
            lastHttpStatus: nullableNumber(entry.lastHttpStatus),
        })
    }
    return {
        hosts,
        nextCursor: typeof value.nextCursor === 'string' ? value.nextCursor : null,
        totals: {
            hosts: Number(totals.hosts),
            monitored: Number(totals.monitored),
            healthy: Number(totals.healthy),
            unhealthy: Number(totals.unhealthy),
            unknown: Number(totals.unknown),
            stale: Number(totals.stale),
        },
    }
}
