import type { Availability } from './overview.ts'

export const copy = {
    en: {
        title: 'Monitoring',
        waiting: 'Waiting for the app…',
        loading: 'Loading hosts…',
        errorTitle: 'Monitoring unavailable',
        loadError: 'The hosts could not be read. The app tries again in a moment.',
        empty: 'No proxy hosts are known yet.',
        summary: (totals: {
            hosts: number
            monitored: number
            healthy: number
            unhealthy: number
        }) =>
            `${totals.monitored} of ${totals.hosts} hosts monitored, ${totals.healthy} healthy, ${totals.unhealthy} unhealthy`,
        host: 'Host',
        state: 'State',
        latency: 'Response time',
        checked: 'Last check',
        never: 'Never',
        availability: {
            healthy: 'Healthy',
            unhealthy: 'Unhealthy',
            unknown: 'Unknown',
            stale: 'No recent check',
            disabled: 'Not monitored',
            host_disabled: 'Host is off',
            domain_removed: 'Domain removed',
            not_checked: 'Not checked yet',
        } satisfies Record<Availability, string>,
    },
    de: {
        title: 'Monitoring',
        waiting: 'Die App wird vorbereitet…',
        loading: 'Hosts werden geladen…',
        errorTitle: 'Monitoring nicht verfügbar',
        loadError: 'Die Hosts konnten nicht gelesen werden. Die App versucht es gleich erneut.',
        empty: 'Es sind noch keine Proxy-Hosts bekannt.',
        summary: (totals: {
            hosts: number
            monitored: number
            healthy: number
            unhealthy: number
        }) =>
            `${totals.monitored} von ${totals.hosts} Hosts überwacht, ${totals.healthy} gesund, ${totals.unhealthy} gestört`,
        host: 'Host',
        state: 'Zustand',
        latency: 'Antwortzeit',
        checked: 'Letzte Prüfung',
        never: 'Nie',
        availability: {
            healthy: 'Gesund',
            unhealthy: 'Gestört',
            unknown: 'Unbekannt',
            stale: 'Keine aktuelle Prüfung',
            disabled: 'Nicht überwacht',
            host_disabled: 'Host ist aus',
            domain_removed: 'Domain entfernt',
            not_checked: 'Noch nicht geprüft',
        } satisfies Record<Availability, string>,
    },
}
