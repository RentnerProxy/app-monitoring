import { randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync } from 'node:fs'

import appConfig from '../../app.config.json'
import { protocolVersion, readBootstrap } from './bootstrap.ts'
import { maxJsonSize } from './json.ts'
import { createPlatformClient } from './platform-client.ts'
import { verifyPlatformContextService } from './platform-context.ts'

function problem(status: number, code: string, title: string): Response {
    return Response.json(
        { type: `urn:rentnerproxy:problem:${code}`, code, status, title, requestId: randomUUID() },
        {
            status,
            headers: { 'Content-Type': 'application/problem+json' },
        },
    )
}

function methodNotAllowed(method: string): Response {
    return new Response(null, { status: 405, headers: { Allow: method } })
}

async function start(): Promise<void> {
    const bootstrap = await readBootstrap()
    await verifyPlatformContextService(createPlatformClient(bootstrap), bootstrap)
    const { appSocket, appAuthorization, installationId } = bootstrap
    const generation = String(bootstrap.generation)

    const previousMask = process.umask(0o117)
    try {
        const server = Bun.serve({
            unix: appSocket,
            development: false,
            maxRequestBodySize: maxJsonSize,
            fetch(request) {
                const authorization = Buffer.from(request.headers.get('Authorization') ?? '')
                if (
                    authorization.length !== appAuthorization.length ||
                    !timingSafeEqual(authorization, appAuthorization) ||
                    request.headers.get('X-App-Installation') !== installationId ||
                    request.headers.get('X-App-Generation') !== generation
                ) {
                    return problem(403, 'scopeDenied', 'Installation context rejected')
                }
                const url = new URL(request.url)
                if (url.search) return problem(404, 'notFound', 'Operation not found')
                if (url.pathname === '/app/v1/health' || url.pathname === '/app/v1/ready') {
                    if (request.method !== 'GET') return methodNotAllowed('GET')
                    return url.pathname === '/app/v1/health'
                        ? Response.json({ healthy: true })
                        : Response.json({
                              ready: true,
                              protocolVersion,
                              dataVersion: appConfig.data.targetVersion,
                              providers: [],
                          })
                }
                return problem(404, 'notFound', 'Operation not found')
            },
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
}

await start().catch(() => process.exit(1))
