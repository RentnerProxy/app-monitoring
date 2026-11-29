/** What the user's permission keys allow the UI to show. */
export interface UiAccess {
    /** The host sent the keys. Without them the UI learns access from refused calls instead. */
    readonly known: boolean
    readonly read: boolean
    readonly write: boolean
}

/**
 * The access of the user from the permission keys of UI bridge 1.2.0: `monitoring-read` to see
 * the hosts, `monitoring-write` to change a policy. A host on an older bridge sends no keys; then
 * the UI offers everything and falls back to the platform's 403. The keys only choose what to
 * show: the platform enforces each operation's permission on every call.
 */
export function uiAccess(permissionKeys: readonly string[] | undefined): UiAccess {
    if (permissionKeys === undefined) return { known: false, read: true, write: true }
    return {
        known: true,
        read: permissionKeys.includes('monitoring-read'),
        write: permissionKeys.includes('monitoring-write'),
    }
}
