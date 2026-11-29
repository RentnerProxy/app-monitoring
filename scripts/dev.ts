import { join } from 'node:path'

import { buildUi } from './build-ui.ts'
import { startDevHost } from './dev/host.ts'

const root = join(import.meta.dir, '..')
const uiDirectory = join(root, 'dist/dev-ui')
// Optional: a disposable PostgreSQL superuser URL for the app database.
const databaseAdminUrl = process.env.APP_DEV_DATABASE_URL
// `--fixtures` serves the UI operations from sample data, without the Linux runtime or a database.
const fixtures = Bun.argv.includes('--fixtures')
// Hosts the local Platform stub lists: one answers, one is unreachable, one is switched off.
const hosts = [
    { id: 'host-app', hostname: 'app.example.net' },
    { id: 'host-down', hostname: 'down.example.net' },
    { id: 'host-off', hostname: 'off.example.net', enabled: false },
]
const probe = (target: { domain: string }) =>
    target.domain === 'down.example.net'
        ? {
              outcome: 'probed',
              probeRevision: 'a'.repeat(64),
              durationMs: 7,
              httpStatus: null,
              failure: { stage: 'upstream', code: 'upstream_unreachable' },
          }
        : undefined
const shutdown = new AbortController()
const stopped = Promise.withResolvers<void>()
const stop = () => {
    shutdown.abort()
    stopped.resolve()
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

try {
    await buildUi(uiDirectory)
    shutdown.signal.throwIfAborted()
    // The host startup stops what it already started when the signal aborts.
    const host = await startDevHost(
        fixtures
            ? { uiDirectory, fixtures, signal: shutdown.signal }
            : {
                  uiDirectory,
                  dataDirectory: join(root, '.app-dev/data'),
                  ...(databaseAdminUrl && { databaseAdminUrl }),
                  hosts,
                  probe,
                  signal: shutdown.signal,
              },
    )
    try {
        console.log('Local Platform stub running at ' + host.url.href)
        const code = await Promise.race([host.exited, stopped.promise])
        if (code !== undefined) throw new Error('Monitoring app stopped with exit code ' + code)
    } finally {
        await host.stop()
    }
} catch (error) {
    // A stop before the host started ends the launcher without starting it.
    if (error !== shutdown.signal.reason) throw error
} finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
}
