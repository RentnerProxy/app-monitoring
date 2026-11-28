import { chmodSync } from 'node:fs'

import { readBootstrap } from './bootstrap.ts'
import { openAppDatabase } from './database.ts'
import { createHandler, problem } from './http.ts'
import { maxJsonSize } from './json.ts'
import { createMonitoringService } from './monitoring/service.ts'
import { createPlatformClient } from './platform-client.ts'
import { verifyPlatformContextService } from './platform-context.ts'

/** Log a failure by name only: messages may carry connection details. */
function log(event: string, detail?: Record<string, unknown>) {
    console.error(JSON.stringify({ event, ...detail }))
}

async function start(): Promise<void> {
    const bootstrap = await readBootstrap()
    const platform = createPlatformClient(bootstrap)
    await verifyPlatformContextService(platform, bootstrap)
    const { appSocket, appAuthorization, installationId } = bootstrap

    // The platform provides the database of an app that declares data. The packaging checks run
    // the app without one: it stays ready, answers 503 for its operations and checks nothing.
    const sql = process.env.RENTNERPROXY_APP_DATABASE_URL_FILE ? await openAppDatabase() : undefined
    if (sql) await sql`SELECT 1 FROM app.host_check_policies LIMIT 1`
    const service = sql ? createMonitoringService({ sql, platform, log }) : undefined
    // Built-in monitoring may still run in the platform: no check is recorded until the app owns it.
    await service?.prepare()

    const handler = createHandler({
        appAuthorization,
        installationId,
        generation: String(bootstrap.generation),
        services: service?.services,
        log,
    })
    const previousMask = process.umask(0o117)
    let server: ReturnType<typeof Bun.serve>
    try {
        server = Bun.serve({
            unix: appSocket,
            development: false,
            maxRequestBodySize: maxJsonSize,
            fetch: handler,
            error() {
                return problem(500, 'internalError', 'Monitoring operation failed')
            },
        })
        try {
            chmodSync(appSocket, 0o660)
        } catch (error) {
            await server.stop(true)
            throw error
        }
    } finally {
        process.umask(previousMask)
    }

    let stopping: Promise<void> | undefined
    const stop = () => {
        stopping ??= (async () => {
            // Give the leases back before the connections close; the platform drains within seconds.
            await service?.stop()
            await server.stop(true).catch(() => undefined)
            await sql?.close({ timeout: 1 }).catch(() => undefined)
        })().finally(() => process.exit(0))
        return stopping
    }
    // Drain from the first moment the socket answers: the workers start only after this.
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    await service?.start()
}

await start().catch((error: unknown) => {
    log('start.failed', { reason: error instanceof Error ? error.name : 'unknown' })
    process.exit(1)
})
