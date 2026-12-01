import { join } from 'node:path'

import openapi from '../../api/openapi.json'
import { isRecord, isRecordId } from '../../src/lib/guards.ts'
import { maxJsonSize, readJson } from '../../src/server/json.ts'

import type { DevHost, DevProbeScript } from './core.ts'
import { createFixtureOperations, FixtureError } from './fixtures.ts'
import { startDevRuntime } from './runtime.ts'

interface DevHostOptions {
    uiDirectory: string
    /**
     * Serve the UI operations from in-memory fixtures instead of the app: no Linux runtime and no
     * database, for local UI work on any system and for the browser tests of the UI.
     */
    fixtures?: boolean
    executable?: string
    dataDirectory?: string
    databaseAdminUrl?: string
    hosts?: readonly DevHost[]
    probe?: DevProbeScript
    databaseName?: string
    port?: number
    /** Cancel the startup: the app is not started, or is stopped again. */
    signal?: AbortSignal
}

/** The permission keys of the app a user of the stub holds, as the platform grants them. */
const permissionVariants: Record<string, readonly string[]> = {
    write: ['monitoring-read', 'monitoring-write'],
    read: ['monitoring-read'],
    none: [],
}

const assetPrefix = '/__app-ui/monitoring-fixture/'
const installationId = 'monitoring-fixture'
const { routes, dialogs } = openapi['x-rentnerproxy-ui']
const assets = new Map([
    ['index.html', { mime: 'text/html; charset=utf-8', destination: 'iframe' }],
    ['app.js', { mime: 'text/javascript; charset=utf-8', destination: 'script' }],
])
const securityHeaders = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
}
const hostPolicy = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "script-src 'self'",
    "frame-src 'self'",
    "connect-src 'self'",
].join('; ')
const locales: readonly (readonly [string, string])[] = [
    ['en', 'English'],
    ['de', 'Deutsch'],
    ['es', 'Español'],
    ['fr-FR', 'Français'],
    ['it', 'Italiano'],
    ['nl', 'Nederlands'],
    ['pl', 'Polski'],
    ['pt-PT', 'Português'],
    ['ja', '日本語 (English fallback)'],
]
const options = (values: readonly (readonly [string, string])[]) =>
    values.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')

function hostDocument(generation: number, fixtures: boolean) {
    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Monitoring app development</title>
    <script defer src="/host.js"></script>
</head>
<body data-installation-id="${installationId}" data-installation-generation="${generation}">
    <h1>Monitoring app development</h1>
    <p>Local Platform stub${fixtures ? ' with fixture operations' : ''}. The app draws its dialog with the platform's UI kit, so this frame stays empty: preview it at <code>/dev/app-ui</code> of a platform dev server with <code>APP_UI_DEV_API</code> set to this stub's <code>/dev/v1/platform-call</code>.</p>
    <label>Theme <select id="theme"><option value="light">Light</option><option value="dark">Dark</option></select></label>
    <label>Language <select id="locale">${options(locales)}</select></label>
    <label>Route <select id="route">${options(routes.map((route) => [route, route]))}</select></label>
    <label>Slot <select id="slot">${options([['proxyHostTab', 'Host row action']])}</select></label>
    <label>Host ID <input id="host-id" value="host-app" size="16"></label>
    <label>Permissions <select id="permissions">${options([
        ['write', 'Read and write'],
        ['read', 'Read only'],
        ['none', 'No access'],
    ])}</select></label>
    <label><input id="send-keys" type="checkbox" checked> Permission keys in context</label>
    <label><input id="app-ready" type="checkbox" checked> App ready</label>
    <button id="replace-frame" type="button">Replace app</button>
    ${fixtures ? '<button id="touch-policy" type="button">Change policy elsewhere</button>' : ''}
    <div id="bridge-failed" role="alert" hidden>
        <p>The app did not connect to the local Platform.</p>
        <button id="retry-frame" type="button">Reload app</button>
    </div>
    <div id="frame-slot"></div>
    <dialog aria-label="Confirm">
        <p>Confirm this change?</p>
        <button id="confirm-dialog" type="button">Confirm</button>
        <button id="cancel-dialog" type="button">Cancel</button>
    </dialog>
</body>
</html>`
}

function assetResponse(request: Request, pathname: string, origin: string, uiDirectory: string) {
    if (!pathname.startsWith(assetPrefix)) return new Response(null, { status: 404 })
    const filename = pathname.slice(assetPrefix.length)
    const asset = assets.get(filename)
    if (!asset) return new Response(null, { status: 404 })
    const document = filename === 'index.html'
    const destination = request.headers.get('Sec-Fetch-Dest')
    const mode = request.headers.get('Sec-Fetch-Mode')
    const requestOrigin = request.headers.get('Origin')
    const allowed = document
        ? mode === 'navigate' && request.headers.get('Sec-Fetch-Site') === 'same-origin'
        : (mode === 'no-cors' || mode === 'cors') &&
          (requestOrigin === null || requestOrigin === 'null')
    if (destination !== asset.destination || !allowed) return new Response(null, { status: 403 })
    const source = origin + assetPrefix
    return new Response(Bun.file(join(uiDirectory, filename)), {
        headers: {
            ...securityHeaders,
            'Content-Type': asset.mime,
            'Content-Security-Policy': [
                "default-src 'none'",
                "base-uri 'none'",
                "form-action 'none'",
                'frame-ancestors ' + origin,
                'script-src ' + source,
                'style-src ' + source,
                'sandbox allow-scripts',
            ].join('; '),
            ...(!document && { 'Access-Control-Allow-Origin': 'null' }),
        },
    })
}

/** A refused call as the platform answers the UI: its own code for the status, never the app's. */
function problem(status: number, code: string, title: string) {
    return { ok: false, problem: { type: 'urn:rentnerproxy:problem:' + code, title, status, code } }
}

/** The platform maps the status of an app error onto its UI problems (`transport.server.ts`). */
function appProblem(status: number) {
    switch (status) {
        case 400:
            return problem(400, 'invalidRequest', 'Invalid app UI request.')
        case 404:
            return problem(404, 'notFound', 'This app UI is unavailable.')
        case 409:
            return problem(409, 'conflict', 'The app rejected the current request state.')
        case 412:
            return problem(409, 'staleGeneration', 'The app has changed. Reload its UI.')
        case 413:
            return problem(413, 'payloadTooLarge', 'App UI payload is too large.')
        case 429:
            return problem(429, 'rateLimited', 'The app has too many active requests.')
        case 502:
            return problem(502, 'appUnavailable', 'The app backend is unavailable.')
        default:
            return problem(503, 'unavailable', 'App UI is unavailable.')
    }
}

function permissionKey(operationId: string) {
    const path = (openapi.paths as Record<string, { post?: unknown }>)[`/app/v1/api/${operationId}`]
    const access = isRecord(path?.post) ? path.post['x-rentnerproxy-access'] : undefined
    return isRecord(access) && typeof access.permissionKey === 'string'
        ? access.permissionKey
        : undefined
}

/** Serve built UI and a bootstrapped app on loopback for local development and browser tests. */
export async function startDevHost({
    uiDirectory,
    fixtures = false,
    executable,
    dataDirectory,
    databaseAdminUrl,
    hosts,
    probe,
    databaseName,
    port = 0,
    signal,
}: DevHostOptions) {
    for (const filename of assets.keys()) {
        if (!(await Bun.file(join(uiDirectory, filename)).exists())) {
            throw new Error('Missing built UI asset: ' + filename)
        }
    }
    const build = await Bun.build({
        entrypoints: [join(import.meta.dir, 'browser.ts')],
        target: 'browser',
        define: {
            APP_ASSET_PREFIX: JSON.stringify(assetPrefix),
            APP_DIALOGS: JSON.stringify(dialogs),
            APP_ROUTES: JSON.stringify(routes),
            APP_PERMISSION_VARIANTS: JSON.stringify(permissionVariants),
        },
    })
    const [browserScript] = build.outputs
    if (!build.success || !browserScript) throw new Error('Could not build the local Platform host')

    const operations = fixtures ? createFixtureOperations() : undefined
    if (!fixtures && !dataDirectory) throw new Error('The app runtime needs a data directory')
    const runtime =
        fixtures || !dataDirectory
            ? undefined
            : await startDevRuntime({
                  dataDirectory,
                  ...(executable && { executable }),
                  ...(databaseAdminUrl && { databaseAdminUrl }),
                  ...(hosts && { hosts }),
                  ...(probe && { probe }),
                  ...(databaseName && { databaseName }),
                  ...(signal && { signal }),
              })
    const generation = runtime?.generation ?? 1

    try {
        const server = Bun.serve({
            hostname: '127.0.0.1',
            port,
            development: false,
            maxRequestBodySize: maxJsonSize,
            async fetch(request, listener) {
                const { host, origin } = listener.url
                if (request.headers.get('Host') !== host) return new Response(null, { status: 403 })
                const { pathname, search } = new URL(request.url)
                if (search) return new Response(null, { status: 404 })
                if (pathname === '/dev/v1/platform-call') {
                    return Response.json(await platformCall(request), { headers: securityHeaders })
                }
                if (pathname === '/dev/v1/call' || pathname === '/dev/v1/touch-policy') {
                    if (
                        request.method !== 'POST' ||
                        request.headers.get('Origin') !== origin ||
                        request.headers.get('Sec-Fetch-Site') !== 'same-origin' ||
                        request.headers.get('Content-Type') !== 'application/json'
                    ) {
                        return new Response(null, { status: 403 })
                    }
                    const value = request.body && (await readJson(request.body).catch(() => null))
                    if (!isRecord(value)) return new Response(null, { status: 400 })
                    if (pathname === '/dev/v1/touch-policy') {
                        if (!operations || !isRecordId(value.hostId)) {
                            return new Response(null, { status: 404 })
                        }
                        return Response.json(
                            { changed: operations.touchPolicy(value.hostId) },
                            { headers: securityHeaders },
                        )
                    }
                    const { operationId, payload, idempotencyKey, permissions } = value
                    if (
                        !isRecordId(idempotencyKey) ||
                        !isRecordId(operationId) ||
                        !isRecord(payload) ||
                        typeof permissions !== 'string' ||
                        !Object.hasOwn(permissionVariants, permissions)
                    ) {
                        return new Response(null, { status: 400 })
                    }
                    const granted = permissionVariants[permissions] ?? []
                    const key = permissionKey(operationId)
                    // The platform requires the operation's permission before it calls the app.
                    const result =
                        key === undefined || !granted.includes(key)
                            ? problem(403, 'scopeDenied', 'App UI access is forbidden.')
                            : await call(operationId, payload, idempotencyKey)
                    return Response.json(result, { headers: securityHeaders })
                }
                if (request.method !== 'GET') return new Response(null, { status: 404 })
                if (pathname === '/') {
                    return new Response(hostDocument(generation, fixtures), {
                        headers: {
                            ...securityHeaders,
                            'Content-Security-Policy': hostPolicy,
                            'Content-Type': 'text/html; charset=utf-8',
                        },
                    })
                }
                if (pathname === '/host.js') {
                    return new Response(browserScript, {
                        headers: {
                            ...securityHeaders,
                            'Content-Type': 'text/javascript; charset=utf-8',
                            'Cross-Origin-Resource-Policy': 'same-origin',
                        },
                    })
                }
                return assetResponse(request, pathname, origin, uiDirectory)
            },
        })

        let stopping: Promise<void> | undefined
        function stop() {
            stopping ??= (async () => {
                try {
                    await server.stop(true)
                } finally {
                    await runtime?.stop()
                }
            })()
            return stopping
        }
        // Fixtures have no app process that could exit.
        const exited = runtime?.exited ?? new Promise<number>(() => undefined)
        return { url: server.url, exited, stop }
    } catch (error) {
        await runtime?.stop()
        throw error
    }

    /**
     * An operation the platform dev server forwards from its app UI preview (`/dev/app-ui` with
     * `APP_UI_DEV_API`). Only a server may call this: a browser request carries `Origin` or
     * `Sec-Fetch-Site`. The preview user's keys are checked like the platform checks them.
     */
    async function platformCall(request: Request) {
        if (
            request.method !== 'POST' ||
            request.headers.has('Origin') ||
            request.headers.has('Sec-Fetch-Site') ||
            request.headers.get('Content-Type') !== 'application/json'
        ) {
            return problem(403, 'scopeDenied', 'Only the platform dev server may call this.')
        }
        const value = request.body && (await readJson(request.body).catch(() => null))
        if (
            !isRecord(value) ||
            !isRecordId(value.operationId) ||
            !isRecordId(value.idempotencyKey) ||
            !isRecord(value.payload) ||
            !Array.isArray(value.permissionKeys) ||
            !value.permissionKeys.every((key) => typeof key === 'string')
        ) {
            return problem(400, 'invalidRequest', 'Invalid app UI request.')
        }
        const key = permissionKey(value.operationId)
        if (key === undefined) return problem(404, 'notFound', 'This app UI is unavailable.')
        if (!value.permissionKeys.includes(key))
            return problem(403, 'scopeDenied', 'App UI access is forbidden.')
        return call(value.operationId, value.payload, value.idempotencyKey)
    }

    async function call(
        operation: string,
        payload: Record<string, unknown>,
        idempotencyKey: string,
    ) {
        if (operations) {
            try {
                const body = operations.call(operation, payload)
                return isRecord(body) ? { ok: true, payload: body } : appProblem(502)
            } catch (error) {
                return appProblem(error instanceof FixtureError ? error.status : 500)
            }
        }
        try {
            const result = await runtime?.callOperation(operation, payload, idempotencyKey)
            if (!result) return appProblem(503)
            if (!result.ok) {
                void result.body?.cancel().catch(() => undefined)
                return appProblem(result.status)
            }
            const body: unknown = await result.json()
            if (isRecord(body)) return { ok: true, payload: body }
        } catch {
            // The local host does not expose the app socket or its errors to the browser.
        }
        return appProblem(502)
    }
}
