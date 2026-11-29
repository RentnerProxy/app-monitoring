import { isGeneration, isRecord, isRecordId } from '@/lib/guards.ts'

import { readProblem, unavailableProblem } from './problem.ts'

interface Binding {
    readonly installId: string
    readonly installationGeneration: number
    readonly generation: number
}

export interface HostContext {
    readonly theme: 'light' | 'dark'
    readonly locale: string
    readonly route: string
    readonly ready: boolean
    /**
     * UI bridge 1.2.0: the app's permission keys the user holds, unqualified. Undefined from a host
     * on an older bridge version, which never sends them.
     */
    readonly permissionKeys: readonly string[] | undefined
}

export interface Context extends Binding, HostContext {}

/** At most the manifest's 64 permission keys, each like a manifest key. */
const maxPermissionKeys = 64
const permissionKey = /^[a-z][a-z0-9-]{0,31}$/u

/**
 * The permission keys of a context: unique, in ascending ASCII order, at most 64, each matching
 * the manifest key pattern. Absent is undefined; anything malformed is null, which makes the whole
 * context invalid.
 */
export function readPermissionKeys(value: unknown): readonly string[] | undefined | null {
    if (value === undefined) return undefined
    if (!Array.isArray(value) || value.length > maxPermissionKeys) return null
    const keys: string[] = []
    for (const key of value) {
        if (typeof key !== 'string' || !permissionKey.test(key)) return null
        const previous = keys.at(-1)
        // Strictly ascending: a duplicate or a key out of order is malformed.
        if (previous !== undefined && previous >= key) return null
        keys.push(key)
    }
    return keys
}

/** The context the host sent, or undefined when any member is malformed. */
export function readHostContext(message: Record<string, unknown>): HostContext | undefined {
    const { theme, locale, route, ready } = message
    const permissionKeys = readPermissionKeys(message.permissionKeys)
    if (
        message.type !== 'context' ||
        (theme !== 'light' && theme !== 'dark') ||
        typeof locale !== 'string' ||
        locale.length > 64 ||
        !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u.test(locale) ||
        !isRecordId(route) ||
        typeof ready !== 'boolean' ||
        permissionKeys === null
    )
        return
    return { theme, locale, route, ready, permissionKeys }
}

interface Session {
    readonly port: MessagePort
    readonly binding: Binding
}

export function sessionKey(binding: Binding) {
    return `${binding.installId}:${binding.installationGeneration}:${binding.generation}`
}

function requestId() {
    const random = crypto.getRandomValues(new Uint8Array(16))
    return Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function connectBridge(onContext: (context: Context | undefined) => void) {
    const control = new MessageChannel()
    const pending = new Map<string, (message?: Record<string, unknown>) => void>()
    let session: Session | undefined

    function reset() {
        session?.port.close()
        for (const finish of pending.values()) finish()
        onContext(undefined)
    }

    control.port1.addEventListener('message', ({ data, ports }: MessageEvent<unknown>) => {
        const [port] = ports
        if (
            !isRecord(data) ||
            data.type !== 'runtime:bootstrap' ||
            data.bridgeVersion !== '1.0.0' ||
            !isRecordId(data.installId) ||
            !isGeneration(data.installationGeneration) ||
            !isGeneration(data.generation) ||
            (session !== undefined &&
                (data.installId !== session.binding.installId ||
                    data.installationGeneration < session.binding.installationGeneration ||
                    data.generation <= session.binding.generation)) ||
            ports.length !== 1 ||
            !port
        ) {
            for (const invalidPort of ports) invalidPort.close()
            return
        }
        reset()
        const { installId, installationGeneration, generation } = data
        const binding = { installId, installationGeneration, generation }
        const active = { port, binding }
        session = active
        port.addEventListener('message', (event: MessageEvent<unknown>) => {
            const message = event.data
            for (const extraPort of event.ports) extraPort.close()
            if (
                event.ports.length > 0 ||
                session !== active ||
                !isRecord(message) ||
                message.installId !== installId ||
                message.installationGeneration !== installationGeneration ||
                message.generation !== generation
            )
                return
            const hostContext = readHostContext(message)
            if (hostContext) onContext({ ...binding, ...hostContext })
            if (isRecordId(message.requestId)) pending.get(message.requestId)?.(message)
        })
        port.start()
        port.postMessage({ type: 'connected', ...binding }, [])
    })
    control.port1.start()
    const nonce = new URLSearchParams(window.location.hash.slice(1)).get('nonce')
    if (nonce && /^[A-Za-z0-9_-]{1,128}$/u.test(nonce) && window.parent !== window) {
        // `location.origin` is the origin of the document URL, not the opaque "null" of the sandbox.
        window.parent.postMessage({ type: 'runtime:ready', nonce }, window.location.origin, [
            control.port2,
        ])
    } else {
        control.port2.close()
    }

    function exchange(
        expectedSession: string,
        request:
            | { type: 'dialog'; dialogId: string }
            | {
                  type: 'apiRequest'
                  operationId: string
                  payload: Record<string, unknown>
                  idempotencyKey: string
              },
        responseType: 'apiResult' | 'dialogResult',
    ) {
        const active = session
        if (!active || sessionKey(active.binding) !== expectedSession) {
            return Promise.resolve(undefined)
        }
        const id = requestId()
        return new Promise<Record<string, unknown> | undefined>((resolve) => {
            const finish = (message?: Record<string, unknown>) => {
                if (message && message.type !== responseType) return
                clearTimeout(timeout)
                pending.delete(id)
                resolve(message)
            }
            const timeout = setTimeout(finish, request.type === 'dialog' ? 60_000 : 10_000)
            pending.set(id, finish)
            try {
                active.port.postMessage({ ...active.binding, ...request, requestId: id }, [])
            } catch {
                finish()
            }
        })
    }

    return {
        /**
         * Call an app operation through the host and return its JSON result. A refused call
         * rejects with the host's problem, a call without an answer with an unavailable one.
         */
        async call(expectedSession: string, operationId: string, payload: Record<string, unknown>) {
            const message = await exchange(
                expectedSession,
                { type: 'apiRequest', operationId, payload, idempotencyKey: requestId() },
                'apiResult',
            )
            const result = message?.result
            if (isRecord(result) && result.ok === true && isRecord(result.payload)) {
                return result.payload
            }
            throw (
                (isRecord(result) && result.ok === false && readProblem(result.problem)) ||
                unavailableProblem()
            )
        },
        /** Ask the host to show one of the dialogs the app declares. */
        async confirm(expectedSession: string, dialogId: string) {
            const message = await exchange(
                expectedSession,
                { type: 'dialog', dialogId },
                'dialogResult',
            )
            return message?.outcome === 'confirmed'
        },
        isCurrent(expectedSession: string) {
            return session !== undefined && sessionKey(session.binding) === expectedSession
        },
        navigate(route: string) {
            session?.port.postMessage({ type: 'navigate', ...session.binding, route }, [])
        },
        close() {
            reset()
            session = undefined
            control.port1.close()
        },
    }
}
