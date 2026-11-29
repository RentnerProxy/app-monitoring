import de from '@/lib/Language/Locales/de.json'
import en from '@/lib/Language/Locales/en.json'

import type { Availability } from './types.ts'

/** The tones a platform host table cell knows; each has a fixed icon and color. */
export type HostCellTone = 'positive' | 'negative' | 'warning' | 'neutral' | 'paused' | 'stale'

/** One cell of the upstream availability column (`HostTableCellsResult`). */
export interface HostCell {
    readonly proxyHostId: string
    readonly status: { readonly tone: HostCellTone; readonly label: { en: string; de: string } }
    readonly measure?: { readonly value: number; readonly unit: 'ms' }
    readonly time?: string
}

const tones: Readonly<Record<Availability, HostCellTone>> = {
    healthy: 'positive',
    unhealthy: 'negative',
    unknown: 'neutral',
    not_checked: 'neutral',
    stale: 'stale',
    disabled: 'paused',
    host_disabled: 'paused',
    domain_removed: 'warning',
}

/**
 * The cell of one host: its availability as a badge, the duration of the last response and the
 * time of the last check. The platform shows German users the German label.
 */
export function hostCell(host: {
    readonly hostId: string
    readonly availability: Availability
    readonly lastCheckedAt: Date | null
    readonly lastDurationMs: number | null
}): HostCell {
    return {
        proxyHostId: host.hostId,
        status: {
            tone: tones[host.availability],
            label: {
                en: en.hostMonitoring.states[host.availability],
                de: de.hostMonitoring.states[host.availability],
            },
        },
        ...(host.lastDurationMs !== null && {
            measure: { value: host.lastDurationMs, unit: 'ms' as const },
        }),
        ...(host.lastCheckedAt && { time: host.lastCheckedAt.toISOString() }),
    }
}
