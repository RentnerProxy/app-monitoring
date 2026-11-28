import { createContext, useContext } from 'react'

import type { MonitoringContextValue } from '../Types/monitoring.types.ts'

export const MonitoringContext = createContext<MonitoringContextValue | null>(null)

/** The session, operations and language of the open document. */
export function useMonitoringContext(): MonitoringContextValue {
    const context = useContext(MonitoringContext)
    if (!context) throw new Error('The Monitoring context is missing')
    return context
}
