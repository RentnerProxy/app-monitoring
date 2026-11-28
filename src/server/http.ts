import { randomUUID, timingSafeEqual } from 'node:crypto'

import { ContractError, parseProtocolDocument } from '@rentnerproxy/app-contracts'

import { isRecordId } from '@/lib/guards.ts'

import appConfig from '../../app.config.json'
import { protocolVersion } from './bootstrap.ts'
import { hasJsonContentType, readJson } from './json.ts'
import { monitoringProvider } from './monitoring/provider.ts'
import { OperationError, operationIds } from './monitoring/operations.ts'

/** What the app serves once its storage is up. */
export interface AppServices {
    operation(id: string, input: unknown, signal: AbortSignal): Promise<unknown>
    provider(body: unknown): Promise<unknown>
}

export interface HandlerOptions {
    appAuthorization: Buffer
    installationId: string
    generation: string
    /** Absent while the platform provides no database: readiness holds, work answers 503. */
    services?: AppServices | undefined
    log?: (event: string, detail?: Record<string, unknown>) => void
}

export function problem(status: number, code: string, title: string): Response {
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

const apiPrefix = '/app/v1/api/'
const providerPrefix = '/app/v1/providers/'

/** The app socket handler: installation context, health and readiness, operations and provider. */
export function createHandler(options: HandlerOptions) {
    const { appAuthorization, installationId, generation, services } = options
    const log = options.log ?? (() => undefined)

    async function readBody(request: Request) {
        if (!isRecordId(request.headers.get('Idempotency-Key'))) {
            return problem(400, 'invalidRequest', 'Invalid idempotency key')
        }
        if (!request.body || !hasJsonContentType(request.headers)) {
            return problem(415, 'invalidRequest', 'Expected a JSON request')
        }
        const body = await readJson(request.body).catch(() => undefined)
        return body === undefined
            ? problem(400, 'invalidRequest', 'Expected a JSON request')
            : { body }
    }

    async function serve(request: Request, run: (body: unknown) => Promise<unknown>) {
        if (request.method !== 'POST') return methodNotAllowed('POST')
        if (!services) return problem(503, 'unavailable', 'The app storage is unavailable')
        const read = await readBody(request)
        if (read instanceof Response) return read
        try {
            return Response.json(await run(read.body))
        } catch (error) {
            if (error instanceof OperationError) {
                return problem(error.status, error.code, error.message)
            }
            if (error instanceof ContractError) {
                return problem(400, 'invalidRequest', 'Invalid request')
            }
            log('request.failed', { reason: error instanceof Error ? error.name : 'unknown' })
            return problem(500, 'internalError', 'Monitoring operation failed')
        }
    }

    return async function handle(request: Request): Promise<Response> {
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
                : Response.json(
                      parseProtocolDocument('AppReadiness', {
                          ready: true,
                          protocolVersion,
                          dataVersion: appConfig.data.targetVersion,
                          providers: [monitoringProvider],
                      }),
                  )
        }
        if (url.pathname.startsWith(apiPrefix)) {
            const id = url.pathname.slice(apiPrefix.length)
            if (!operationIds.includes(id)) return problem(404, 'notFound', 'Operation not found')
            return serve(request, (body) => services!.operation(id, body, request.signal))
        }
        if (url.pathname === providerPrefix + monitoringProvider.id) {
            return serve(request, (body) => services!.provider(body))
        }
        return problem(404, 'notFound', 'Operation not found')
    }
}
