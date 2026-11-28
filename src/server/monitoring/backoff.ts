export type BackoffReason = 'busy' | 'rateLimited' | 'unavailable'

/** How long the first failure of each kind pauses probing before jitter. */
const baseMs: Record<BackoffReason, number> = {
    busy: 1_000,
    rateLimited: 10_000,
    unavailable: 5_000,
}
const maxMs = 60_000

/**
 * Exponential backoff with jitter. Each failure of a kind doubles its pause up to a minute, and
 * the pause is drawn from the upper half of that range so that processes do not retry in step.
 * A success starts every kind over.
 */
export function createBackoff(random: () => number = Math.random) {
    const failures: Record<BackoffReason, number> = { busy: 0, rateLimited: 0, unavailable: 0 }
    return {
        /** The pause for the next failure of this kind in milliseconds. */
        fail(reason: BackoffReason) {
            failures[reason] += 1
            const ceiling = Math.min(maxMs, baseMs[reason] * 2 ** (failures[reason] - 1))
            return Math.round(ceiling * (0.5 + 0.5 * random()))
        },
        succeed() {
            failures.busy = 0
            failures.rateLimited = 0
            failures.unavailable = 0
        },
    }
}
