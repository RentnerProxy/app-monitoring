import { isRecordId } from '@/lib/guards.ts'

export type FrameSlot = 'navigation' | 'proxyHostTab'

export interface FrameTarget {
    readonly slot: FrameSlot
    /** The proxy host of the `proxyHostTab` slot, when the host passed exactly one valid ID. */
    readonly hostId: string | undefined
}

/**
 * The slot and host the platform put into the document fragment next to the nonce. A document
 * without the `proxyHostTab` slot is the navigation page. The host ID must match the
 * `HostSelector` pattern of the API, so an invalid one never reaches an operation.
 */
export function readFrameTarget(hash: string): FrameTarget {
    const fragment = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
    const slots = fragment.getAll('slot')
    if (slots.length !== 1 || slots[0] !== 'proxyHostTab') {
        return { slot: 'navigation', hostId: undefined }
    }
    const [hostId, ...others] = fragment.getAll('hostId')
    return {
        slot: 'proxyHostTab',
        hostId: others.length === 0 && isRecordId(hostId) ? hostId : undefined,
    }
}
