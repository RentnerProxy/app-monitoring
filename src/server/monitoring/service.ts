import type { SQL } from 'bun'

import type { AppServices } from '../http.ts'
import type { PlatformClient } from '../platform-client.ts'
import { createCheckStore } from './checks.ts'
import { createCursorCodec } from './cursor.ts'
import { createHostDirectory } from './directory.ts'
import { createHandoff } from './handoff.ts'
import { createHostStore } from './hosts.ts'
import { createIncidentPublisher, createOutboxStore } from './incidents.ts'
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

/**
 * Wire storage, platform calls, scheduler, operations, provider, the legacy handoff and the incident
 * publisher of one running generation. `prepare` runs before anything is served and holds the engine
 * back until the app owns monitoring; `start` begins the work.
 */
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
    const publisher = createIncidentPublisher({
        store: createOutboxStore(sql),
        ports,
        ...(log && { log }),
    })
    const handoff = createHandoff({
        sql,
        ports,
        // The engine is thawed: check at once. The outages of the export are asserted first.
        onCommitted: () => {
            publisher.start()
            scheduler.wake()
        },
        ...(log && { log }),
    })
    let stopped = false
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
    return {
        services,
        scheduler,
        handoff,
        publisher,
        /** Hold the engine back unless the app owns monitoring. Call before serving requests. */
        prepare: () => handoff.prepare(),
        async start() {
            if (stopped) return
            scheduler.start()
            const committed = await handoff.committed()
            // A drain that began while the database was read starts no worker.
            if (stopped) return
            if (committed) publisher.start()
            handoff.start()
        },
        /** Stop all work; the scheduler gives its leases back first. */
        async stop() {
            stopped = true
            const listing = directory.stop()
            await scheduler.stop().catch(() => undefined)
            await listing
            await handoff.stop().catch(() => undefined)
            await publisher.stop().catch(() => undefined)
        },
    }
}
