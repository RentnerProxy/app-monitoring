/**
 * A stand-in backend for the dev runtime tests, started as `fake-app.ts <mode> <report>`. It reads
 * the bootstrap from stdin and writes what the launcher handed it to the report file. Then it
 * calls the platform context like the real backend and serves readiness:
 *
 * - `ready` answers at once.
 * - `slow-ready` sends the headers and the first byte at once, and the rest a minute later. It
 *   creates `<report>.probed` when the first such reply is under way.
 * - `exit` exits before it serves.
 */
import { writeFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'

import app from '../../../app.config.json'

interface Bootstrap {
    installationId: string
    generation: number
    versions: { appProtocol: string }
    appSocket: string
    coreSocket: string
    coreCredential: string
}

export interface FakeAppReport {
    appSocket: string
    urlFile: string | null
    urlFileExists: boolean
}

const [mode, report] = Bun.argv.slice(2)
if (!mode || !report) throw new Error('Usage: fake-app.ts <mode> <report>')
const bootstrap = JSON.parse(await Bun.stdin.text()) as Bootstrap
const urlFile = process.env.RENTNERPROXY_APP_DATABASE_URL_FILE ?? null
const received: FakeAppReport = {
    appSocket: bootstrap.appSocket,
    urlFile,
    urlFileExists: urlFile !== null && (await Bun.file(urlFile).exists()),
}
// Publish the report whole, so a test that polls for it never reads a partial file.
await writeFile(report + '.tmp', JSON.stringify(received))
await rename(report + '.tmp', report)
if (mode === 'exit') process.exit(3)

await fetch('http://localhost/platform/v1/context', {
    unix: bootstrap.coreSocket,
    headers: {
        Authorization: 'Bearer ' + bootstrap.coreCredential,
        'X-App-Installation': bootstrap.installationId,
        'X-App-Generation': String(bootstrap.generation),
    },
})
const readiness = new TextEncoder().encode(
    JSON.stringify({
        ready: true,
        protocolVersion: bootstrap.versions.appProtocol,
        dataVersion: app.data.targetVersion,
        providers: [],
    }),
)
const server = Bun.serve({
    unix: bootstrap.appSocket,
    development: false,
    fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname === '/app/v1/health') return Response.json({ healthy: true })
        if (pathname !== '/app/v1/ready') return new Response(null, { status: 404 })
        const headers = { 'Content-Type': 'application/json' }
        if (mode !== 'slow-ready') return new Response(readiness, { headers })
        const body = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(readiness.subarray(0, 1))
                // Give the reply a moment to leave before the test acts on it.
                await Bun.sleep(50)
                writeFileSync(report + '.probed', '')
                await Bun.sleep(60_000)
                controller.enqueue(readiness.subarray(1))
                controller.close()
            },
        })
        return new Response(body, { headers })
    },
})
process.once('SIGTERM', () => {
    void server.stop(true).finally(() => process.exit(0))
})
