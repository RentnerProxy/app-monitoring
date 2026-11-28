import type { SQL } from 'bun'

export const frozenKey = 'engine.frozen'

/**
 * Hold the engine back, or let it run again. While frozen no check is claimed, no result is
 * recorded, no policy changes and retention deletes nothing: the legacy handoff import writes the
 * tables alone.
 */
export async function setFrozen(sql: SQL, frozen: boolean) {
    if (frozen) {
        await sql`
            INSERT INTO app.app_state (key, value) VALUES (${frozenKey}, 'true'::jsonb)
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`
    } else {
        await sql`DELETE FROM app.app_state WHERE key = ${frozenKey}`
    }
}

export async function isFrozen(sql: SQL) {
    const [row] = await sql`SELECT 1 AS frozen FROM app.app_state WHERE key = ${frozenKey}`
    return row !== undefined
}
