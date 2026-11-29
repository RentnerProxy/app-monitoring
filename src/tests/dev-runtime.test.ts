import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { dropDevDatabase } from '../../scripts/dev/database.ts'
import { startDevRuntime } from '../../scripts/dev/runtime.ts'
import { adminUrl, queryAdminUrl } from './support/database.ts'
import type { FakeAppReport } from './support/fake-app.ts'

// The fake backend runs from a shell wrapper in the temporary directory, so these tests stay out of
// runtime.test.ts: the appliance step mounts /tmp without exec.
const linuxTest = test.skipIf(process.platform !== 'linux')

interface Fixture {
    dataDirectory: string
    /** An executable that starts the fake backend in this mode. */
    executable: (mode: 'ready' | 'slow-ready' | 'exit') => Promise<string>
    /** What the fake backend received, once it has started. */
    report: () => Promise<FakeAppReport | undefined>
    /** Whether a slow readiness reply is under way, so the runtime waits for its body. */
    probed: () => Promise<boolean>
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

async function withFakeApp(run: (fixture: Fixture) => Promise<void>) {
    const directory = await mkdtemp(join(tmpdir(), 'monitoring-dev-runtime-'))
    const reportFile = join(directory, 'report.json')
    const script = join(import.meta.dir, 'support/fake-app.ts')
    try {
        await run({
            dataDirectory: join(directory, 'data'),
            async executable(mode) {
                const path = join(directory, 'app-' + mode)
                const command = [process.execPath, '--no-env-file', script, mode, reportFile]
                await writeFile(path, '#!/bin/sh\nexec ' + command.map(quote).join(' ') + '\n', {
                    mode: 0o755,
                })
                return path
            },
            async report() {
                const text = await readFile(reportFile, 'utf8').catch(() => undefined)
                return text === undefined ? undefined : (JSON.parse(text) as FakeAppReport)
            },
            probed: () => exists(reportFile + '.probed'),
        })
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}

const exists = (path: string) =>
    stat(path).then(
        () => true,
        () => false,
    )

linuxTest('The readiness probe keeps to the startup deadline, including its body', () =>
    withFakeApp(async ({ dataDirectory, executable, report }) => {
        const started = performance.now()
        await expect(
            startDevRuntime({
                dataDirectory,
                executable: await executable('slow-ready'),
                startupTimeoutMs: 1_000,
            }),
        ).rejects.toThrow('Timed out waiting for Monitoring app readiness')
        // The body would arrive a minute later; a new five-second probe would have waited longer.
        expect(performance.now() - started).toBeLessThan(2_500)
        const received = await report()
        if (!received) throw new Error('The fake backend did not start')
        expect(await exists(dirname(received.appSocket))).toBe(false)
    }),
)

linuxTest('A cancelled startup stops the app and removes the runtime directory', () =>
    withFakeApp(async ({ dataDirectory, executable, report, probed }) => {
        await expect(
            startDevRuntime({
                dataDirectory,
                executable: await executable('ready'),
                signal: AbortSignal.abort(),
            }),
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(await report()).toBeUndefined()

        const shutdown = new AbortController()
        const startup = startDevRuntime({
            dataDirectory,
            executable: await executable('slow-ready'),
            startupTimeoutMs: 30_000,
            signal: shutdown.signal,
        })
        // Cancel while the runtime waits for the body of a readiness reply.
        while (!(await probed())) await Bun.sleep(20)
        const received = await report()
        if (!received) throw new Error('The fake backend did not start')
        const cancelled = performance.now()
        shutdown.abort()
        await expect(startup).rejects.toMatchObject({ name: 'AbortError' })
        expect(performance.now() - cancelled).toBeLessThan(2_000)
        expect(await exists(dirname(received.appSocket))).toBe(false)
    }),
)

test.skipIf(process.platform !== 'linux' || !adminUrl)(
    'The database URL file stays in the private runtime directory and goes with it',
    () =>
        withFakeApp(async ({ dataDirectory, executable, report }) => {
            if (!adminUrl) return
            const databaseName = 'test_' + randomBytes(6).toString('hex')
            const options = {
                dataDirectory,
                databaseAdminUrl: queryAdminUrl(adminUrl),
                databaseName,
            }
            try {
                const runtime = await startDevRuntime({
                    ...options,
                    executable: await executable('ready'),
                })
                const received = await report()
                try {
                    expect(received?.urlFileExists).toBe(true)
                    expect(received?.urlFile).toBe(runtime.databaseUrlFile ?? '')
                    expect(dirname(received?.urlFile ?? '')).toBe(
                        dirname(received?.appSocket ?? '/'),
                    )
                    expect(await exists(join(dataDirectory, 'database-url'))).toBe(false)
                } finally {
                    await runtime.stop()
                }
                expect(await exists(received?.urlFile ?? '')).toBe(false)

                // A failed startup removes the file too.
                await expect(
                    startDevRuntime({ ...options, executable: await executable('exit') }),
                ).rejects.toThrow('Monitoring app exited before readiness')
                const failed = await report()
                expect(failed?.urlFileExists).toBe(true)
                expect(await exists(failed?.urlFile ?? '')).toBe(false)
                expect(await exists(join(dataDirectory, 'database-url'))).toBe(false)
            } finally {
                await dropDevDatabase(adminUrl, databaseName)
            }
        }),
    20_000,
)
