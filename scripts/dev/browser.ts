import { isGeneration, isRecord, isRecordId } from '../../src/lib/guards.ts'

declare const APP_ASSET_PREFIX: string
declare const APP_DIALOGS: string[]
declare const APP_ROUTES: string[]
/** The permission keys of each variant of the stub, sorted like the platform sends them. */
declare const APP_PERMISSION_VARIANTS: Record<string, string[]>

function requiredElement<ElementType extends Element>(selector: string) {
    const element = document.querySelector<ElementType>(selector)
    if (!element) throw new Error('Missing local Platform control: ' + selector)
    return element
}

const holder = requiredElement<HTMLDivElement>('#frame-slot')
const theme = requiredElement<HTMLSelectElement>('#theme')
const locale = requiredElement<HTMLSelectElement>('#locale')
const route = requiredElement<HTMLSelectElement>('#route')
const ready = requiredElement<HTMLInputElement>('#app-ready')
const sendKeys = requiredElement<HTMLInputElement>('#send-keys')
const slot = requiredElement<HTMLSelectElement>('#slot')
const hostId = requiredElement<HTMLInputElement>('#host-id')
const permissions = requiredElement<HTMLSelectElement>('#permissions')
const touchPolicy = document.querySelector<HTMLButtonElement>('#touch-policy')
const dialog = requiredElement<HTMLDialogElement>('dialog')
const failure = requiredElement<HTMLElement>('#bridge-failed')
const installId = document.body.dataset.installationId
const installationGeneration = Number(document.body.dataset.installationGeneration)
if (!isRecordId(installId) || !isGeneration(installationGeneration)) {
    throw new Error('Missing local Platform installation context')
}
const installation = { installId, installationGeneration }
/** How long a frame has to load, announce itself and connect, each counted from its own start. */
const handshakeMs = 5_000
let generation = 0
let requests = 0
/** Calls by operation, for browser tests that prove a view made none. */
const calls: Record<string, number> = {}
/** What the app drew through the UI kit, for browser tests: record count, elements, dialog title. */
const remote = { records: 0, elements: new Set<string>(), dialogs: new Set<string>(), heading: '' }

function collectRemote(node: unknown) {
    if (!isRecord(node) || typeof node.element !== 'string' || typeof node.id !== 'string') return
    remote.elements.add(node.element)
    if (node.element === 'ui-dialog') {
        remote.dialogs.add(node.id)
        if (isRecord(node.properties) && typeof node.properties.heading === 'string')
            remote.heading = node.properties.heading
    }
    if (Array.isArray(node.children)) for (const child of node.children) collectRemote(child)
}

function receiveRemote(records: unknown[]) {
    for (const record of records) {
        if (!Array.isArray(record)) continue
        if (record[0] === 0) collectRemote(record[2])
        else if (
            record[0] === 3 &&
            record[2] === 'heading' &&
            remote.dialogs.has(String(record[1]))
        )
            remote.heading = String(record[3])
    }
    remote.records += records.length
    document.body.dataset.remoteRecords = String(remote.records)
    document.body.dataset.remoteElements = [...remote.elements].toSorted().join(' ')
    document.body.dataset.remoteHeading = remote.heading
}
let bridge: ReturnType<typeof openBridge> | undefined

function openBridge(nextGeneration: number) {
    const binding = { ...installation, generation: nextGeneration }
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, '0'),
    ).join('')
    const frame = document.createElement('iframe')
    frame.id = 'monitoring-app'
    frame.title = 'Monitoring app'
    // The platform shows the host tab in a modal at least 24rem high, the navigation page larger.
    frame.width = '960'
    frame.height = slot.value === 'proxyHostTab' ? '384' : '640'
    frame.setAttribute('sandbox', 'allow-scripts')
    // Like the platform: the slot, and the host ID only for the host tab, in the fragment.
    const fragment = new URLSearchParams({ nonce, slot: slot.value })
    if (slot.value === 'proxyHostTab' && hostId.value) fragment.set('hostId', hostId.value)
    frame.src = APP_ASSET_PREFIX + 'index.html#' + fragment.toString()

    let control: MessagePort | undefined
    let session: MessagePort | undefined
    let dialogRequest: string | undefined
    let loaded = false
    let connected = false
    let closed = false
    const pending = new Set<string>()
    const active = new AbortController()
    let handshakeTimeout = window.setTimeout(fail, handshakeMs)

    function close() {
        if (closed) return
        closed = true
        active.abort()
        clearTimeout(handshakeTimeout)
        control?.close()
        session?.close()
        if (dialogRequest) {
            dialogRequest = undefined
            dialog.close()
        }
    }

    /** Never end a session silently: close it and tell the developer, who can reload the app. */
    function fail() {
        if (closed) return
        close()
        frame.remove()
        failure.hidden = false
    }

    function sendContext() {
        if (!connected || closed) return
        session?.postMessage({
            type: 'context',
            ...binding,
            theme: theme.value,
            locale: locale.value,
            route: route.value,
            ready: ready.checked,
            // UI bridge 1.2.0 always sends the keys; unchecked, the stub acts like an older host.
            ...(sendKeys.checked && {
                permissionKeys: APP_PERMISSION_VARIANTS[permissions.value] ?? [],
            }),
        })
    }

    function receiveReady(event: MessageEvent<unknown>) {
        if (event.source !== frame.contentWindow) return
        const [transferred] = event.ports
        const message = event.data
        if (
            event.origin !== 'null' ||
            control ||
            !isRecord(message) ||
            message.type !== 'runtime:ready' ||
            message.nonce !== nonce ||
            !transferred ||
            event.ports.length !== 1
        ) {
            for (const port of event.ports) port.close()
            return
        }
        window.removeEventListener('message', receiveReady)
        control = transferred
        control.onmessageerror = fail
        control.onmessage = (event) => {
            for (const port of event.ports) port.close()
            fail()
        }
        // A frame that announced itself gets the full deadline to finish loading, however late it
        // announced itself.
        restartHandshake()
        control.start()
        bootstrap()
    }

    function restartHandshake() {
        clearTimeout(handshakeTimeout)
        handshakeTimeout = window.setTimeout(fail, handshakeMs)
    }

    function receiveLoad() {
        if (loaded) {
            fail()
            return
        }
        loaded = true
        bootstrap()
    }

    function bootstrap() {
        if (!loaded || !control || session || closed) return
        // The connect deadline starts with the bootstrap, after both ready and load arrived.
        restartHandshake()
        const channel = new MessageChannel()
        session = channel.port1
        session.onmessageerror = fail
        session.onmessage = receiveSession
        session.start()
        control.postMessage({ type: 'runtime:bootstrap', bridgeVersion: '1.0.0', ...binding }, [
            channel.port2,
        ])
    }

    function receiveSession(event: MessageEvent<unknown>) {
        for (const port of event.ports) port.close()
        const message = event.data
        if (
            closed ||
            event.ports.length !== 0 ||
            !isRecord(message) ||
            message.installId !== binding.installId ||
            message.installationGeneration !== binding.installationGeneration ||
            message.generation !== binding.generation
        ) {
            return
        }
        if (!connected) {
            if (message.type === 'connected') {
                connected = true
                clearTimeout(handshakeTimeout)
                sendContext()
            }
            return
        }
        if (message.type === 'remote:mutate' && Array.isArray(message.records)) {
            receiveRemote(message.records)
            return
        }
        if (
            message.type === 'navigate' &&
            typeof message.route === 'string' &&
            APP_ROUTES.includes(message.route)
        ) {
            route.value = message.route
            sendContext()
            return
        }
        const requestId = message.requestId
        if (!isRecordId(requestId) || pending.has(requestId) || dialogRequest === requestId) return
        if (
            message.type === 'dialog' &&
            typeof message.dialogId === 'string' &&
            APP_DIALOGS.includes(message.dialogId)
        ) {
            if (dialogRequest) {
                sendDialogResult(requestId, 'cancelled')
                return
            }
            dialogRequest = requestId
            dialog.showModal()
            return
        }
        if (message.type !== 'apiRequest' || !isRecordId(message.idempotencyKey)) return
        if (!ready.checked) {
            sendApiResult(requestId, undefined)
            return
        }
        const { operationId, idempotencyKey, payload } = message
        if (isRecordId(operationId) && isRecord(payload)) {
            dispatchOperation(requestId, operationId, idempotencyKey, payload)
        }
    }

    function sendDialogResult(requestId: string, outcome: 'confirmed' | 'cancelled') {
        if (!closed) session?.postMessage({ type: 'dialogResult', ...binding, requestId, outcome })
    }

    function settleDialog(outcome: 'confirmed' | 'cancelled') {
        if (!dialogRequest) return
        sendDialogResult(dialogRequest, outcome)
        dialogRequest = undefined
        dialog.close()
    }

    function dispatchOperation(
        requestId: string,
        operationId: string,
        idempotencyKey: string,
        payload: Record<string, unknown>,
    ) {
        if (pending.size >= 8) {
            sendApiResult(requestId, undefined)
            return
        }
        // Serialize first: a payload that cannot be sent must not hold a slot nothing would free.
        let body: string
        try {
            body = JSON.stringify({
                operationId,
                idempotencyKey,
                payload,
                permissions: permissions.value,
            })
        } catch {
            sendApiResult(requestId, undefined)
            return
        }
        requests += 1
        calls[operationId] = (calls[operationId] ?? 0) + 1
        document.body.dataset.appRpcs = String(requests)
        document.body.dataset.calls = JSON.stringify(calls)
        pending.add(requestId)
        void fetch('/dev/v1/call', {
            signal: active.signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
        })
            .then(async (response) => {
                const reply: unknown = response.ok ? await response.json() : undefined
                sendApiResult(requestId, isRecord(reply) ? reply : undefined)
            })
            .catch(() => sendApiResult(requestId, undefined))
            .finally(() => pending.delete(requestId))
            .catch(fail)
    }

    /** Forward the stub's answer, a payload or a platform problem, as the host's `apiResult`. */
    function sendApiResult(requestId: string, reply: Record<string, unknown> | undefined) {
        if (closed) return
        const result =
            reply?.ok === true && isRecord(reply.payload)
                ? { ok: true, payload: reply.payload }
                : {
                      ok: false,
                      problem: {
                          type: 'urn:rentnerproxy:problem:unavailable',
                          title: 'Operation unavailable',
                          status: 502,
                          code: 'unavailable',
                          ...(reply?.ok === false && isRecord(reply.problem) && reply.problem),
                          requestId,
                      },
                  }
        session?.postMessage({ type: 'apiResult', ...binding, requestId, result })
    }

    window.addEventListener('message', receiveReady, { signal: active.signal })
    frame.addEventListener('load', receiveLoad, { signal: active.signal })
    holder.replaceChildren(frame)
    return { close, isClosed: () => closed, sendContext, settleDialog }
}

function replaceFrame() {
    bridge?.close()
    failure.hidden = true
    route.value = 'overview'
    generation += 1
    document.body.dataset.generation = String(generation)
    bridge = openBridge(generation)
}

for (const control of [theme, locale, route, ready, permissions, sendKeys]) {
    control.addEventListener('change', () => bridge?.sendContext())
}
requiredElement('#replace-frame').addEventListener('click', replaceFrame)
// Another slot or host is another document, as in the platform.
slot.addEventListener('change', replaceFrame)
hostId.addEventListener('change', replaceFrame)
/** Mark whether the stub changed the policy: only an answer that says so counts. */
async function touchCurrentPolicy() {
    const response = await fetch('/dev/v1/touch-policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostId: hostId.value }),
    })
    const body: unknown = response.ok ? await response.json() : undefined
    return isRecord(body) && body.changed === true
}
touchPolicy?.addEventListener('click', () => {
    delete touchPolicy.dataset.changed
    void touchCurrentPolicy()
        .catch(() => false)
        .then((changed) => {
            touchPolicy.dataset.changed = String(changed)
        })
})
requiredElement('#retry-frame').addEventListener('click', replaceFrame)
requiredElement('#confirm-dialog').addEventListener('click', () =>
    bridge?.settleDialog('confirmed'),
)
requiredElement('#cancel-dialog').addEventListener('click', () => bridge?.settleDialog('cancelled'))
dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    bridge?.settleDialog('cancelled')
})
// A page kept for Back and Forward keeps its frame and ports, so only a real unload closes them.
window.addEventListener('pagehide', (event) => {
    if (!event.persisted) bridge?.close()
})
window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return
    if (bridge?.isClosed()) replaceFrame()
    else bridge?.sendContext()
})
replaceFrame()
