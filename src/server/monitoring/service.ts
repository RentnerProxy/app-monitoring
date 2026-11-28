import type { SQL } from 'bun'

import type { AppServices } from '../http.ts'
import type { PlatformClient } from '../platform-client.ts'
import { createCheckStore } from './checks.ts'
import { createCursorCodec } from './cursor.ts'
import { createHostDirectory } from './directory.ts'
import { createHostStore } from './hosts.ts'
import { runOperation } from './operations.ts'
import { createPlatformPorts } from './platform.ts'
import { createPolicyStore } from './policies.ts'
import { invokeMonitoringProvider } from './provider.ts'
import { sweepHistory } from './retention.ts'
import { createScheduler } from './scheduler.ts'

interface ServiceOptions {
    sql: SQL
    platform: PlatformClient
    log?: (event: string, detail?: Record<string, unknown>) => void
}

/** Wire storage, platform calls, scheduler, operations and provider of one running generation. */
export function createMonitoringService({ sql, platform, log }: ServiceOptions) {
    const policies = createPolicyStore(sql)
    const cursors = createCursorCodec()
    const ports = createPlatformPorts(platform)
    const directory = createHostDirectory(ports, createHostStore(sql))
    const scheduler = createScheduler({
        store: createCheckStore(sql),
        directory,
        ports,
        sweep: () => sweepHistory(sql),
        ...(log && { log }),
    })
    const services: AppServices = {
        operation: (id, input, signal) =>
            runOperation(id, input, {
                store: policies,
                cursors,
                directory,
                signal,
                changed: () => scheduler.wake(),
                // The key follows the saved version, so a retry reuses it and records one event.
                audit: (hostId, version) =>
                    platform.call('recordAuditEvent', {
                        idempotencyKey: `policy-${version}`,
                        body: {
                            action: 'host-policy-saved',
                            outcome: 'succeeded',
                            resourceId: hostId,
                        },
                    }),
            }),
        provider: (body) => invokeMonitoringProvider(policies, body),
    }
    return { services, scheduler }
}
