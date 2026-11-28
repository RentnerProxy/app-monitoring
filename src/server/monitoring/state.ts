import type { SQL } from 'bun'

export const frozenKey = 'engine.frozen'

/** The advisory lock key of the freeze, fixed for this app. */
const freezeLock = 7_421_917

/**
 * Take the freeze lock in shared mode for the rest of the transaction. Every writer of monitoring
 * data takes it first, before it reads the flag and before any row lock, so writers run in
 * parallel with each other but never overlap a change of the flag.
 */
export async function lockEngineShared(transaction: SQL) {
    await transaction`SELECT pg_advisory_xact_lock_shared(${freezeLock}::bigint)`
}

/** Take the freeze lock exclusively: it waits for every writer that holds it shared. */
export async function lockEngineExclusive(transaction: SQL) {
    await transaction`SELECT pg_advisory_xact_lock(${freezeLock}::bigint)`
}

/**
 * Hold the engine back, or let it run again. Setting the flag waits for every writer that read
 * "unfrozen" to commit or roll back, and a writer that starts afterwards sees the flag. So once
 * this returns, no claim, result, policy change or retention sweep writes until it is cleared:
 * the legacy handoff import writes the tables alone.
 */
export async function setFrozen(sql: SQL, frozen: boolean) {
    await sql.begin(async (transaction) => {
        await lockEngineExclusive(transaction)
        if (frozen) {
            await transaction`
                INSERT INTO app.app_state (key, value) VALUES (${frozenKey}, 'true'::jsonb)
                ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`
        } else {
            await transaction`DELETE FROM app.app_state WHERE key = ${frozenKey}`
        }
    })
}

export async function isFrozen(sql: SQL) {
    const [row] = await sql`SELECT 1 AS frozen FROM app.app_state WHERE key = ${frozenKey}`
    return row !== undefined
}
