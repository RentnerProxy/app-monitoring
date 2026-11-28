const version = 1
const ivBytes = 12
const context = new TextEncoder().encode('rentnerproxy.monitoring.overview-cursor')
const hostId = /^[a-z0-9][a-z0-9_-]{0,63}$/u

/** A cursor that cannot be read or does not belong to this process. */
export class InvalidCursorError extends Error {
    constructor() {
        super('The cursor is not valid')
        this.name = 'InvalidCursorError'
    }
}

/**
 * Opaque page cursors. The platform filters the list per user, so the last host ID of an
 * unfiltered page would reveal a host the user may not see. A cursor is `base64url(version byte,
 * random IV, AES-GCM(host ID))` under a random key of this process: it reveals nothing, differs
 * on every call, and a tampered, foreign or older cursor does not decrypt. A restart invalidates
 * every cursor; the reader starts again from the first page.
 */
export function createCursorCodec(key?: CryptoKey) {
    const generated =
        key ??
        crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const material = async () => key ?? (await (generated as Promise<CryptoKey>))
    return {
        async encode(id: string) {
            const iv = crypto.getRandomValues(new Uint8Array(ivBytes))
            const sealed = new Uint8Array(
                await crypto.subtle.encrypt(
                    { name: 'AES-GCM', iv, additionalData: context },
                    await material(),
                    new TextEncoder().encode(id),
                ),
            )
            const token = new Uint8Array(1 + ivBytes + sealed.length)
            token[0] = version
            token.set(iv, 1)
            token.set(sealed, 1 + ivBytes)
            return Buffer.from(token).toString('base64url')
        },
        /** The host ID the cursor stands for, or an InvalidCursorError. */
        async decode(cursor: string) {
            const token = Buffer.from(cursor, 'base64url')
            if (
                token.length < 1 + ivBytes + 16 + 1 ||
                token[0] !== version ||
                token.toString('base64url') !== cursor
            ) {
                throw new InvalidCursorError()
            }
            try {
                const opened = await crypto.subtle.decrypt(
                    {
                        name: 'AES-GCM',
                        iv: token.subarray(1, 1 + ivBytes),
                        additionalData: context,
                    },
                    await material(),
                    token.subarray(1 + ivBytes),
                )
                const id = new TextDecoder('utf-8', { fatal: true }).decode(opened)
                if (!hostId.test(id)) throw new InvalidCursorError()
                return id
            } catch {
                throw new InvalidCursorError()
            }
        },
    }
}

export type CursorCodec = ReturnType<typeof createCursorCodec>
