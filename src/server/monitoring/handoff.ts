import { setTimeout as delay } from 'node:timers/promises'

import type { SQL } from 'bun'

import { PROBE_TIMEOUT_MAX_MS } from '@/lib/monitoring/config.ts'

import { PlatformApiError } from '../platform-client.ts'
import { createExportReader, InvalidExport } from './handoff-format.ts'
import {
    countRows,
    discardImport,
    hasMonitoringRows,
    insertRows,
    readHandoffRecord,
    writeHandoffRecord,
    type HandoffRecord,
} from './handoff-store.ts'
import type { PlatformPorts } from './platform.ts'
import { frozenKey, isFrozen, setFrozen } from './state.ts'

export interface HandoffDeps {
    sql: SQL
    ports: Pick<PlatformPorts, 'getHandoff' | 'beginHandoff' | 'readHandoffPart' | 'commitHandoff'>
    /** The platform transferred ownership and the tables hold the export: publish and run. */
    onCommitted?: () => void
    log?: (event: string, detail?: Record<string, unknown>) => void
    /** Pauses in milliseconds. The defaults suit a platform that restarts or is briefly away. */
    delays?: Partial<typeof defaultDelays>
    random?: () => number
}

const defaultDelays = {
    /** The first pause after a transient failure, doubled up to `transientMax`. */
    transient: 1_000,
    transientMax: 60_000,
    /** The platform does not offer the export yet, denies it or holds it for another owner. */
    unavailable: 60_000,
    /** After a failed import: look again for another export. */
    failed: 300_000,
}

/** The result of one pass over the handoff. */
export type HandoffStep = 'committed' | 'failed'

/** The SQLSTATE of a failed statement, in the places Bun reports it. */
function sqlState(error: unknown) {
    if (typeof error !== 'object' || error === null) return undefined
    const { errno, code } = error as { errno?: unknown; code?: unknown }
    return [errno, code].find((value) => typeof value === 'string' && /^[0-9A-Z]{5}$/u.test(value))
}

/**
 * An export that violates a column type or a constraint is an invalid export, not an outage. The
 * reason names the SQLSTATE and never the values of the row.
 */
function invalidReason(error: unknown) {
    if (error instanceof InvalidExport) return error.message
    const state = sqlState(error)
    return typeof state === 'string' && (state.startsWith('22') || state.startsWith('23'))
        ? `The database refused a row (SQLSTATE ${state})`
        : undefined
}

function describe(error: unknown) {
    if (error instanceof PlatformApiError) return `${error.problem.status} ${error.problem.code}`
    return error instanceof Error ? error.name : 'unknown'
}

/**
 * Take over built-in monitoring from the platform, restart-safe.
 *
 * While the app does not own monitoring, the engine stays frozen: the platform still checks the
 * hosts, so a second productive job would count every check and announce every outage twice. The
 * import reads the whole fixed export in one transaction, so a crash, a lost connection or an
 * invalid part leaves no row behind. Only then does the app tell the platform to commit, and only
 * after the commit is recorded does the engine run. Every step can be repeated: the platform
 * returns the same export and the same commit result for a repeated request.
 */
export function createHandoff(deps: HandoffDeps) {
    const { sql, ports } = deps
    const log = deps.log ?? (() => undefined)
    const delays = { ...defaultDelays, ...deps.delays }
    const random = deps.random ?? Math.random
    const controller = new AbortController()
    const { signal } = controller
    let loop: Promise<void> | undefined

    /** The engine runs only for the owner of monitoring, and holds back until the commit is known. */
    async function prepare() {
        const record = await readHandoffRecord(sql)
        if (record?.phase === 'committed') {
            // A crash between the record and the thaw leaves the flag set.
            if (await isFrozen(sql)) await setFrozen(sql, false)
        } else {
            await setFrozen(sql, true)
        }
    }

    /**
     * Record that the export cannot be used. What an earlier import of another export left goes
     * with it, so that a failed record never stands for rows: the tables hold only what the app
     * held before the handoff, and the import accepts nothing but empty tables.
     */
    async function fail(digest: string | null, reason: string) {
        await sql.begin(async (transaction) => {
            if ((await readHandoffRecord(transaction))?.phase === 'imported') {
                await discardImport(transaction)
            }
            await writeHandoffRecord(transaction, { phase: 'failed', digest, detail: { reason } })
        })
        log('handoff.failed', { reason })
    }

    /**
     * Replace what an earlier import left with this export, all or nothing. The engine is frozen
     * under the exclusive lock of `setFrozen`, so no writer of the tables is running: no lock is
     * needed here, and the engine's own pass is not held up while the parts are read.
     */
    async function importExport(digest: string, partCount: number) {
        const summary = await sql.begin(async (transaction) => {
            const [frozen] = await transaction`
                SELECT 1 AS frozen FROM app.app_state WHERE key = ${frozenKey}`
            if (!frozen) throw new Error('The engine is not frozen')
            const previous = await readHandoffRecord(transaction)
            // Rows of a committed handoff are the app's own data and are never replaced.
            if (previous?.phase === 'committed') throw new Error('The handoff is committed')
            // Only the rows of an earlier import of this handoff are replaced, never other rows.
            if (previous?.phase === 'imported') await discardImport(transaction)
            if (await hasMonitoringRows(transaction)) {
                throw new InvalidExport('The app already holds monitoring rows')
            }
            const reader = createExportReader(PROBE_TIMEOUT_MAX_MS)
            for (let sequence = 0; sequence < partCount; sequence += 1) {
                signal.throwIfAborted()
                // oxlint-disable-next-line no-await-in-loop -- Parts are read and stored in order.
                const part = reader.accept(await ports.readHandoffPart(digest, sequence, signal))
                if ('rows' in part) await insertRows(transaction, part.kind, part.rows)
            }
            const read = reader.finish()
            // The tables must hold exactly what the end part counted.
            const stored = await countRows(transaction)
            for (const kind of ['policies', 'observations', 'incidents'] as const) {
                if (stored[kind] !== read.counts[kind]) {
                    throw new InvalidExport(`The stored ${kind} differ from the export`)
                }
            }
            await writeHandoffRecord(transaction, {
                phase: 'imported',
                digest,
                detail: { partCount, ...read.counts, timeoutsAboveCap: read.timeoutsAboveCap },
            })
            return read
        })
        log('handoff.imported', {
            ...summary.counts,
            timeoutsAboveCap: summary.timeoutsAboveCap,
        })
    }

    /** Record ownership, then let the engine run. The order is what a restart relies on. */
    async function finish(digest: string, detail: HandoffRecord['detail']) {
        await writeHandoffRecord(sql, { phase: 'committed', digest, detail })
        await setFrozen(sql, false)
        log('handoff.committed')
        deps.onCommitted?.()
    }

    /** One pass: inspect, begin, import, commit. Throws on a failure that is worth another try. */
    async function step(): Promise<HandoffStep> {
        const record = await readHandoffRecord(sql)
        if (record?.phase === 'committed') {
            await prepare()
            // A retry after a failed thaw is the first to see the commit: start the work as well.
            deps.onCommitted?.()
            return 'committed'
        }
        let status = await ports.getHandoff(signal)
        if (status.state === 'platform') status = await ports.beginHandoff(signal)
        if (status.state === 'committed') {
            if (record?.phase === 'imported' && record.digest === status.digest) {
                await finish(status.digest, record.detail)
                return 'committed'
            }
            // The platform gave monitoring to this installation without this app's import: its
            // rows are gone, so running on would lose the history and the open outages.
            if (record?.phase !== 'failed') await fail(status.digest, 'committedWithoutImport')
            return 'failed'
        }
        const { digest, partCount } = status
        if (record?.phase === 'failed' && record.digest === digest) return 'failed'
        let detail = record?.phase === 'imported' && record.digest === digest ? record.detail : null
        if (!detail) {
            try {
                await importExport(digest, partCount)
            } catch (error) {
                const reason = invalidReason(error)
                if (reason === undefined) throw error
                await fail(digest, reason)
                return 'failed'
            }
            detail = (await readHandoffRecord(sql))?.detail ?? {}
        }
        await ports.commitHandoff(digest, signal)
        await finish(digest, detail)
        return 'committed'
    }

    function pause(failures: number, error: unknown) {
        if (
            error instanceof PlatformApiError &&
            [403, 404, 409].includes(error.problem.status) &&
            !error.staleGeneration
        ) {
            return delays.unavailable
        }
        const base = Math.min(delays.transientMax, delays.transient * 2 ** Math.min(failures, 16))
        return Math.round(base * (0.5 + 0.5 * random()))
    }

    async function run() {
        let failures = 0
        while (!signal.aborted) {
            let wait: number
            try {
                const result = await step()
                if (result === 'committed') return
                wait = delays.failed
            } catch (error) {
                if (signal.aborted) return
                // A newer generation owns the installation: nothing here can succeed any more.
                if (error instanceof PlatformApiError && error.staleGeneration) {
                    log('generation.stale')
                    return
                }
                failures += 1
                wait = pause(failures, error)
                log('handoff.retry', { reason: describe(error), pauseMs: wait })
            }
            // oxlint-disable-next-line no-await-in-loop -- One pass at a time.
            await delay(wait, undefined, { signal }).catch(() => undefined)
        }
    }

    return {
        prepare,
        step,
        /** Whether the platform transferred ownership, as recorded. */
        async committed() {
            return (await readHandoffRecord(sql))?.phase === 'committed'
        },
        start() {
            loop ??= run().catch((error: unknown) =>
                log('handoff.stopped', { reason: describe(error) }),
            )
        },
        async stop() {
            controller.abort()
            await loop
        },
    }
}

export type Handoff = ReturnType<typeof createHandoff>
