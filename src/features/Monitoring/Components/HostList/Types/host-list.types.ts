import type { OverviewHost } from '@/lib/monitoring/Types/views.types.ts'

export interface HostListProps {
    readonly onOpenHost: (hostId: string) => void
}

export interface HostListLogicResult {
    readonly state: {
        readonly title: string
        readonly summary: string | undefined
        /** What the page is waiting for or why it shows no hosts; empty once hosts are shown. */
        readonly status: string
        readonly hosts: readonly OverviewHost[]
        readonly empty: boolean
    }
}
