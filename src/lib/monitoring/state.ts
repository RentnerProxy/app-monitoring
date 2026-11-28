import type { MonitoringSettings } from './settings.ts'
import type { Outcome, StateChange, StateSnapshot } from './types.ts'

/** A policy that has not seen a result: unknown availability and no streak. */
export const initialState: StateSnapshot = {
    state: 'unknown',
    failureCount: 0,
    recoveryCount: 0,
    failureStartedAt: null,
    recoveryStartedAt: null,
}

/**
 * Advance the availability by one observation, exactly like built-in host monitoring.
 *
 * An unknown observation keeps the state and clears any streak. An unhealthy observation turns an
 * unknown or healthy host unhealthy after `failureThreshold` in a row, and opens an outage; a
 * healthy observation turns an unhealthy host healthy after `recoveryThreshold` in a row, and ends
 * it. Any other observation interrupts the streak.
 */
export function advanceState(
    previous: StateSnapshot,
    outcome: Outcome,
    settings: Pick<MonitoringSettings, 'failureThreshold' | 'recoveryThreshold'>,
    now: Date,
): StateChange {
    const cleared = {
        failureCount: 0,
        recoveryCount: 0,
        failureStartedAt: null,
        recoveryStartedAt: null,
    }
    if (outcome.status === 'unknown') {
        return { snapshot: { state: previous.state, ...cleared }, transition: null }
    }
    if (outcome.status === 'healthy') {
        if (previous.state !== 'unhealthy') {
            return { snapshot: { state: 'healthy', ...cleared }, transition: null }
        }
        const count = Math.min(previous.recoveryCount + 1, settings.recoveryThreshold)
        const firstObservedAt = previous.recoveryStartedAt ?? now
        if (count < settings.recoveryThreshold) {
            return {
                snapshot: {
                    state: 'unhealthy',
                    ...cleared,
                    recoveryCount: count,
                    recoveryStartedAt: firstObservedAt,
                },
                transition: null,
            }
        }
        return {
            snapshot: { state: 'healthy', ...cleared },
            transition: { kind: 'recovery', firstObservedAt, confirmedAt: now, code: outcome.code },
        }
    }
    if (previous.state === 'unhealthy') {
        return { snapshot: { state: 'unhealthy', ...cleared }, transition: null }
    }
    const count = Math.min(previous.failureCount + 1, settings.failureThreshold)
    const firstObservedAt = previous.failureStartedAt ?? now
    if (count < settings.failureThreshold) {
        return {
            snapshot: {
                state: previous.state,
                ...cleared,
                failureCount: count,
                failureStartedAt: firstObservedAt,
            },
            transition: null,
        }
    }
    return {
        snapshot: { state: 'unhealthy', ...cleared },
        transition: { kind: 'outage', firstObservedAt, confirmedAt: now, code: outcome.code },
    }
}
