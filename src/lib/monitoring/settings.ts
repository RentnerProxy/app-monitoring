import { MONITORING_DEFAULTS } from './config.ts'

/** One host policy: which domain to probe, how often, and when a streak changes the state. */
export interface MonitoringSettings {
    domain: string
    enabled: boolean
    intervalSeconds: number
    timeoutMs: number
    expectedStatus: number
    failureThreshold: number
    recoveryThreshold: number
    retentionDays: number
    sampleLimit: number
    incidentLimit: number
}

export const settingNames = [
    'domain',
    'enabled',
    'intervalSeconds',
    'timeoutMs',
    'expectedStatus',
    'failureThreshold',
    'recoveryThreshold',
    'retentionDays',
    'sampleLimit',
    'incidentLimit',
] as const satisfies readonly (keyof MonitoringSettings)[]

/** Fill every setting the caller left out with the built-in default. */
export function withDefaults(
    input: Partial<Omit<MonitoringSettings, 'domain'>> & { domain: string },
): MonitoringSettings {
    return { ...MONITORING_DEFAULTS, ...input }
}

export function sameSettings(left: MonitoringSettings, right: MonitoringSettings) {
    return settingNames.every((name) => left[name] === right[name])
}
