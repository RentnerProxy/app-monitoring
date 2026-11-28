/** How the Monitoring UI reads the app: the same pages, caps and refresh as built-in monitoring. */
export const MONITORING_UI = {
    /** The policy and the history of the open host refresh this often. */
    pollIntervalMs: 15_000,
    /** The host list of the navigation page refreshes this often. */
    overviewRefreshMs: 30_000,
    /** Pages of 100 hosts; an installation is sized for 1,000. */
    overviewPageLimit: 100,
    overviewMaxPages: 12,
    historyPageLimit: 100,
    historyLoadedLimit: 300,
    historySlots: 40,
    tablePageSizes: [5, 10, 20, 50],
    tablePageSize: 10,
    searchDebounceMs: 300,
} as const
