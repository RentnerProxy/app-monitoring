/** How the Monitoring dialog reads the app: the same pages, caps and refresh as built-in monitoring. */
export const MONITORING_UI = {
    /** The policy and the history of the open host refresh this often. */
    pollIntervalMs: 15_000,
    historyPageLimit: 100,
    historyLoadedLimit: 300,
    historySlots: 40,
    tablePageSize: 10,
} as const
