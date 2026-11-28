import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
    currentProtocolVersion,
    negotiateVersions,
    parseProtocolDocument,
} from '@rentnerproxy/app-contracts'

import appConfig from '../../app.config.json'
import { isRecord } from '../../src/lib/guards.ts'
import { startDevCore, type DevHost, type DevProbeScript } from './core.ts'
import { provisionDevDatabase } from './database.ts'
import {
    createDevPlatformState,
    type DevHandoffOptions,
    type DevPlatformState,
} from './platform-state.ts'

const timeoutMs = 5_000
/**
 * The versions the stub platform tells the app: negotiated from the manifest like the platform
 * does, so the lower bounds of its ranges, offered by a platform at the current protocol.
 */
export const negotiatedVersions = negotiateVersions(appConfig.requires, {
    platformApi: currentProtocolVersion,
    appProtocol: currentProtocolVersion,
    uiBridge: currentProtocolVersion,
})

interface RuntimeOptions {
    dataDirectory: string
    executable?: string
    generation?: number
    launcher?: 'platform' | 'candidate'
    rejectContext?: boolean
    /** A PostgreSQL superuser URL. The stub then provisions the app database like the platform. */
    databaseAdminUrl?: string
    /** Proxy hosts the stub lists and probes. */
    hosts?: readonly DevHost[]
    probe?: DevProbeScript
    /** The built-in monitoring the stub hands over. Defaults to a platform without rows. */
    handoff?: DevHandoffOptions
    /** The platform state of an earlier runtime: the same platform, the app restarted. */
    state?: DevPlatformState
    /** The database name for the provisioned roles and database. Defaults to dev. */
    databaseName?: string
    /** Tell the app other versions than the negotiated ones, to prove that it refuses them. */
    versions?: typeof negotiatedVersions
}

interface Scope {
    generation?: number
    credential?: string
}

export async function startDevRuntime({
    dataDirectory,
    executable,
    generation = 1,
    launcher = 'platform',
    rejectContext = false,
    databaseAdminUrl,
    hosts,
    probe,
    handoff,
    state,
    databaseName = 'dev',
    versions = negotiatedVersions,
}: RuntimeOptions) {
    if (process.platform !== 'linux') {
        throw new Error(
            'The Monitoring dev runtime uses Linux Unix sockets. Run it on Linux or WSL.',
        )
    }
    const cwd = resolve(dataDirectory)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const socketDirectory = await mkdtemp('/tmp/rentnerproxy-monitoring-')
    const coreSocket = join(socketDirectory, 'core.sock')
    const appSocket = join(socketDirectory, 'app.sock')
    const installationId = 'monitoring-fixture'
    const binding = {
        appId: appConfig.id,
        installationId,
        generation,
        runtimeProfile: appConfig.requires.runtimeProfile,
        versions,
    }
    const encoding = launcher === 'candidate' ? 'hex' : 'base64url'
    const coreCredential = randomBytes(32).toString(encoding)
    const appCredential = randomBytes(32).toString(encoding)
    let core: ReturnType<typeof startDevCore> | undefined
    let child: ReturnType<typeof Bun.spawn> | undefined
    let stopping: Promise<void> | undefined

    function headers(credential: string, scope?: Scope) {
        return {
            Authorization: 'Bearer ' + (scope?.credential ?? credential),
            'X-App-Installation': installationId,
            'X-App-Generation': String(scope?.generation ?? generation),
        }
    }

    function fetchCore(scope?: Scope) {
        return fetch('http://localhost/platform/v1/context', {
            unix: coreSocket,
            headers: headers(coreCredential, scope),
            signal: AbortSignal.timeout(timeoutMs),
        })
    }

    function fetchApp(path: 'health' | 'ready', scope?: Scope) {
        return fetch('http://localhost/app/v1/' + path, {
            unix: appSocket,
            headers: headers(appCredential, scope),
            signal: AbortSignal.timeout(timeoutMs),
        })
    }

    function callOperation(
        operation: string,
        payload: Record<string, unknown>,
        idempotencyKey: string = randomUUID(),
        scope?: Scope,
    ) {
        return fetch('http://localhost/app/v1/api/' + operation, {
            unix: appSocket,
            method: 'POST',
            headers: {
                ...headers(appCredential, scope),
                'Content-Type': 'application/json',
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
        })
    }

    function callProvider(body: unknown, idempotencyKey: string = randomUUID(), scope?: Scope) {
        return fetch('http://localhost/app/v1/providers/monitoring', {
            unix: appSocket,
            method: 'POST',
            headers: {
                ...headers(appCredential, scope),
                'Content-Type': 'application/json',
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        })
    }

    function stop() {
        stopping ??= (async () => {
            try {
                if (child && child.exitCode === null && child.signalCode === null) {
                    const backend = child
                    backend.kill('SIGTERM')
                    const force = setTimeout(() => backend.kill('SIGKILL'), 500)
                    try {
                        await backend.exited
                    } finally {
                        clearTimeout(force)
                    }
                }
            } finally {
                try {
                    await core?.stop()
                } finally {
                    await rm(socketDirectory, { recursive: true, force: true })
                }
            }
        })()
        return stopping
    }

    try {
        const context = { ...binding, capabilities: appConfig.capabilities }
        core = startDevCore({
            socket: coreSocket,
            credential: coreCredential,
            context: parseProtocolDocument('PlatformContext', context),
            rejectContext,
            ...(hosts && { hosts }),
            ...(probe && { probe }),
            state: state ?? createDevPlatformState(handoff),
        })
        const platform = core
        const descriptor = {
            formatVersion: 1,
            ...binding,
            appSocket,
            coreSocket,
            appCredential,
            coreCredential,
        }
        const command = executable
            ? [resolve(executable)]
            : [
                  process.execPath,
                  '--no-env-file',
                  join(import.meta.dir, '../../src/server/index.ts'),
              ]
        const env: Record<string, string> = {}
        if (launcher === 'platform') env.RENTNERPROXY_APP_BOOTSTRAP_FD = '0'
        if (databaseAdminUrl) {
            // Like the platform, hand the app a private URL file for its runtime role.
            const urlFile = join(cwd, 'database-url')
            const url = await provisionDevDatabase(databaseAdminUrl, databaseName)
            await rm(urlFile, { force: true })
            await writeFile(urlFile, url + '\n', { mode: 0o400 })
            env.RENTNERPROXY_APP_DATABASE_URL_FILE = urlFile
        }
        child = Bun.spawn({
            cmd:
                launcher === 'candidate'
                    ? [
                          '/bin/sh',
                          '-ceu',
                          'exec 3<&0 </dev/null; exec "$@" serve',
                          'app',
                          ...command,
                      ]
                    : command,
            cwd,
            env,
            stdin: new Blob([JSON.stringify(descriptor)]),
            stdout: 'ignore',
            stderr: 'inherit',
        })
        const launched = child
        const deadline = performance.now() + timeoutMs
        while (performance.now() < deadline) {
            if (launched.exitCode !== null || launched.signalCode !== null) {
                throw new Error('Monitoring app exited before readiness')
            }
            const readiness = await fetchApp('ready').catch(() => undefined)
            if (readiness?.ok) {
                const body: unknown = await readiness.json()
                if (
                    platform.contextCalls() === 1 &&
                    isRecord(body) &&
                    body.ready === true &&
                    body.protocolVersion === versions.appProtocol &&
                    body.dataVersion === appConfig.data.targetVersion
                ) {
                    return {
                        installationId,
                        generation,
                        contextCalls: platform.contextCalls,
                        /** The stub platform, to change its hosts and probe answers. */
                        core: platform,
                        exited: launched.exited,
                        fetchApp,
                        fetchCore,
                        callOperation,
                        callProvider,
                        stop,
                    }
                }
                throw new Error(
                    'Monitoring app did not report readiness after a Platform context call',
                )
            }
            await Bun.sleep(20)
        }
        throw new Error('Timed out waiting for Monitoring app readiness')
    } catch (error) {
        await stop()
        throw error
    }
}
