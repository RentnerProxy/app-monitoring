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
    recordedAbort,
    writeHandoffRecord,
    type AbortInput,
    type HandoffRecord,
} from './handoff-store.ts'
import type { PlatformPorts } from './platform.ts'
import { frozenKey, isFrozen, setFrozen } from './state.ts'

export interface HandoffDeps {
    sql: SQL
    ports: Pick<
        PlatformPorts,
        'getHandoff' | 'beginHandoff' | 'readHandoffPart' | 'commitHandoff' | 'abortHandoff'
    >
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
    /** After a failure the app cannot undo: look again. */
    failed: 300_000,
    /**
     * After the platform took a refused export back, built-in monitoring runs again. Look for
     * another export only after this pause: every look fences built-in monitoring until the app
     * has either imported or refused it, and an export that stays invalid would repeat that.
     */
    refused: 3_600_000,
}

/**
 * The result of one pass over the handoff.
 *
 * - `committed`: the app owns monitoring.
 * - `refused`: the app refused the export and the platform took it back; built-in monitoring runs.
 * - `waiting`: the platform offers no source for monitoring, so nothing was begun.
 * - `failed`: the platform committed a handoff this app did not import; nothing can be undone.
 */
export type HandoffStep = 'committed' | 'failed' | 'refused' | 'waiting'

/** One pass can find that the platform changed under it and ask for another look. */
type Pass = HandoffStep | 'reinspect'
const maxPasses = 3

/** The longest detail the platform accepts. */
const maxDetail = 500

/** The SQLSTATE of a failed statement, in the places Bun reports it. */
function sqlState(error: unknown) {
    if (typeof error !== 'object' || error === null) return undefined
    const { errno, code } = error as { errno?: unknown; code?: unknown }
    return [errno, code].find((value) => typeof value === 'string' && /^[0-9A-Z]{5}$/u.test(value))
}

/**
 * Detail the platform shows to administrators: one line of printable ASCII, at most 500 characters.
 * It names positions and columns and never a value of the export.
 */
function oneLine(text: string) {
    const line = text
        .replaceAll(/[^\x21-\x7e]+/gu, ' ')
        .trim()
        .slice(0, maxDetail)
    return line === '' ? undefined : line
}

/** Classes of SQLSTATE that a retry cannot fix: a missing object, a limit, an internal error. */
const permanentStorageClasses = ['42', '54', '0A', 'XX']

/**
 * What the app tells the platform when it refuses the export, or undefined for a failure that is
 * worth another try. A format or constraint violation is an invalid export, an unknown format an
 * unsupported one, and a storage failure that no retry fixes a failed import. The detail names the
 * position, the column or the SQLSTATE and never the values of a row.
 */
export function refusalOf(error: unknown): AbortInput | undefined {
    if (error instanceof InvalidExport) {
        return { reason: error.abortReason, detail: oneLine(error.message) }
    }
    const state = sqlState(error)
    if (typeof state !== 'string') return undefined
    if (state.startsWith('22') || state.startsWith('23')) {
        return {
            reason: 'invalidExport',
            detail: `The database refused a row (SQLSTATE ${state})`,
        }
    }
    return permanentStorageClasses.some((prefix) => state.startsWith(prefix))
        ? {
              reason: 'importFailed',
              detail: `The database could not store the export (SQLSTATE ${state})`,
          }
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
 *
 * An export the app cannot use is refused: the app records the refusal, then tells the platform
 * with `abortLegacyHandoff`, so that built-in monitoring resumes. The engine stays frozen, because
 * the platform owns monitoring again and a second productive job would count every check twice.
 * The record keeps the digest and the abort until the platform confirms, so a restart repeats the
 * same abort under the same key, and the same digest is never read again.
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
     * Record that the export cannot be used, and what is to be told the platform about it. What an
     * earlier import of another export left goes with it, so that a failed record never stands for
     * rows: the tables hold only what the app held before the handoff, and the import accepts
     * nothing but empty tables.
     */
    async function fail(digest: string | null, reason: string, abort?: AbortInput) {
        const detail = { reason, ...(abort && { abort }) }
        await sql.begin(async (transaction) => {
            if ((await readHandoffRecord(transaction))?.phase === 'imported') {
                await discardImport(transaction)
            }
            await writeHandoffRecord(transaction, { phase: 'failed', digest, detail })
        })
        log('handoff.failed', { reason })
        return detail
    }

    /**
     * Tell the platform that the app refuses the export of this digest, repeating what the record
     * holds under the key of the digest. The record becomes `refused` only once the platform
     * confirmed, so that a lost answer or a restart repeats the abort. The engine is not thawed.
     */
    async function abort(
        digest: string,
        detail: HandoffRecord['detail'],
        input: AbortInput,
    ): Promise<Pass> {
        try {
            await ports.abortHandoff(digest, input.reason, input.detail, signal)
        } catch (error) {
            if (error instanceof PlatformApiError && !error.staleGeneration) {
                // Committing retired the built-in state for good: nothing can be given back.
                if (error.problem.code === 'handoffCommitted') return reconcileCommitted(digest)
                // The platform holds another export or owner than the one refused: look again.
                if (error.problem.code === 'conflict') return 'reinspect'
            }
            throw error
        }
        await writeHandoffRecord(sql, {
            phase: 'refused',
            digest,
            detail: { ...detail, abort: input },
        })
        log('handoff.refused', { reason: input.reason })
        return 'refused'
    }

    /**
     * The platform committed the handoff that the app was refusing. The app finishes locally only
     * when its own record shows that it imported exactly this export; with nothing imported, the
     * built-in state is gone and running would lose the history, so the engine stays frozen.
     */
    async function reconcileCommitted(digest: string): Promise<Pass> {
        const record = await readHandoffRecord(sql)
        if (record?.phase === 'committed') {
            await prepare()
            deps.onCommitted?.()
            return 'committed'
        }
        if (record?.phase === 'imported') {
            // Rows that the app imported are never discarded here, whatever digest they belong to:
            // the platform's own status says which export it committed.
            const status = await ports.getHandoff(signal)
            if (status.state !== 'committed') return 'reinspect'
            return keepImport(record, status.digest)
        }
        await fail(digest, 'committedWithoutImport')
        return 'failed'
    }

    /**
     * The platform committed `committed` while the app holds an import. When it is the same export,
     * the commit is finished locally. Otherwise rows and record stay as they are and the engine
     * stays frozen: nothing is deleted for a handoff the platform committed, and the next pass
     * looks at the same record again.
     */
    async function keepImport(record: HandoffRecord, committed: string): Promise<Pass> {
        if (record.digest === committed) {
            await finish(committed, record.detail)
            return 'committed'
        }
        log('handoff.committedOther')
        return 'failed'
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
                throw new InvalidExport('The app already holds monitoring rows', 'importFailed')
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
                    throw new InvalidExport(
                        `The stored ${kind} differ from the export`,
                        'importFailed',
                    )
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

    /** Whether the pause after a refusal is over. */
    function refusalPassed(record: HandoffRecord) {
        return Date.now() - Date.parse(record.at) >= delays.refused
    }

    /** One look at the platform: begin, import and commit, or refuse the export and abort. */
    async function inspect(): Promise<Pass> {
        const record = await readHandoffRecord(sql)
        if (record?.phase === 'committed') {
            await prepare()
            // A retry after a failed thaw is the first to see the commit: start the work as well.
            deps.onCommitted?.()
            return 'committed'
        }
        const pending = recordedAbort(record)
        let status = await ports.getHandoff(signal)
        if (status.state === 'platform') {
            if (record?.phase === 'failed' && pending) {
                // The platform already has the domain back, whether the abort's answer was lost or
                // an administrator reset the installation: the refusal stands, and it knows it too.
                await writeHandoffRecord(sql, {
                    phase: 'refused',
                    digest: record.digest,
                    detail: record.detail,
                })
                log('handoff.refused', { reason: pending.reason, platform: status.refused?.reason })
                return 'refused'
            }
            // The platform tells whether it offers a source, so begin is not probed for a 404.
            if (status.offered === false) return 'waiting'
            // A refused export is looked at again only after a pause: begin fences built-in
            // monitoring until the app has imported or refused what it exports.
            if (record?.phase === 'refused' && !refusalPassed(record)) return 'refused'
            status = await ports.beginHandoff(signal)
        }
        if (status.state === 'committed') {
            if (record?.phase === 'imported') return keepImport(record, status.digest)
            // The platform gave monitoring to this installation without this app's import: its
            // rows are gone, so running on would lose the history and the open outages. A refusal
            // that was waiting for its abort can no longer be told.
            if (record?.phase !== 'failed' || pending) {
                await fail(status.digest, 'committedWithoutImport')
            }
            return 'failed'
        }
        const { digest, partCount } = status
        // The export of a digest the app refused, now or after a re-begin, is never read again.
        if (pending && record?.digest === digest) return abort(digest, record.detail, pending)
        if (record?.phase === 'failed' && record.digest === digest) return 'failed'
        let detail = record?.phase === 'imported' && record.digest === digest ? record.detail : null
        if (!detail) {
            try {
                await importExport(digest, partCount)
            } catch (error) {
                const refusal = refusalOf(error)
                if (!refusal) throw error
                // An import of another export that the platform committed meanwhile is not ours to
                // discard, even though this export is refused.
                const current = await readHandoffRecord(sql)
                if (current?.phase === 'imported' && current.digest !== digest) {
                    const latest = await ports.getHandoff(signal)
                    if (latest.state === 'committed') return keepImport(current, latest.digest)
                }
                const failed = await fail(digest, refusal.detail ?? refusal.reason, refusal)
                return abort(digest, failed, refusal)
            }
            detail = (await readHandoffRecord(sql))?.detail ?? {}
        }
        await ports.commitHandoff(digest, signal)
        await finish(digest, detail)
        return 'committed'
    }

    /** One pass over the handoff. Throws on a failure that is worth another try. */
    async function step(): Promise<HandoffStep> {
        for (let pass = 0; pass < maxPasses; pass += 1) {
            // oxlint-disable-next-line no-await-in-loop -- Each look follows what the last one changed.
            const result = await inspect()
            if (result !== 'reinspect') return result
        }
        throw new Error('The handoff keeps changing')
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
                wait =
                    result === 'refused'
                        ? delays.refused
                        : result === 'waiting'
                          ? delays.unavailable
                          : delays.failed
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
