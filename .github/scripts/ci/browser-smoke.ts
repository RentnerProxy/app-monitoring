import { equal } from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { chromium, expect } from '@playwright/test'

import { dropDevDatabase } from '../../../scripts/dev/database.ts'
import { startDevHost } from '../../../scripts/dev/host.ts'
import { queryAdminUrl } from '../../../src/tests/support/database.ts'

const [packageDirectory] = Bun.argv.slice(2)
if (!packageDirectory || !isAbsolute(packageDirectory)) {
    throw new Error('Expected the absolute extracted package directory')
}

// With a disposable PostgreSQL the packaged backend runs with its database and lists a host.
const database = process.env.APP_TEST_DATABASE_URL
const databaseName = 'smoke_' + randomBytes(6).toString('hex')
const dataDirectory = await mkdtemp(join(tmpdir(), 'monitoring-browser-'))
try {
    const host = await startDevHost({
        uiDirectory: join(packageDirectory, 'ui'),
        executable: join(packageDirectory, 'bin/app'),
        dataDirectory,
        hosts: [{ id: 'host-app', hostname: 'app.example.net' }],
        ...(database && { databaseAdminUrl: queryAdminUrl(database), databaseName }),
    })
    try {
        const browser = await chromium.launch({ timeout: 10_000 })
        try {
            const page = await browser.newPage({ serviceWorkers: 'block' })
            page.setDefaultTimeout(8_000)
            // Keep the session port the app opened, to send the host requests the UI never would.
            await page.addInitScript(() => {
                const post = MessagePort.prototype.postMessage
                MessagePort.prototype.postMessage = function (message: unknown, ...rest: never[]) {
                    const data = message as { type?: unknown } | null
                    if (data?.type === 'connected') {
                        Object.assign(globalThis, { appSession: { port: this, binding: data } })
                    }
                    return post.call(this, message, ...rest)
                }
            })
            const external: string[] = []
            const errors: string[] = []
            page.on('pageerror', (error) => errors.push(error.message))
            await page.route('**/*', (route) => {
                const url = new URL(route.request().url())
                if (url.origin === host.url.origin) return route.continue()
                external.push(url.origin)
                return route.abort()
            })
            await page.goto(host.url.href, { timeout: 10_000 })
            const frame = page.frameLocator('#monitoring-app')
            await expect(page.locator('#monitoring-app')).toHaveAttribute(
                'sandbox',
                'allow-scripts',
            )
            await expect(frame.getByRole('heading', { name: 'Monitoring' })).toBeVisible()
            if (database) {
                await expect(frame.getByRole('row', { name: /app\.example\.net/u })).toBeVisible()
                await expect(frame.getByText('Monitoring disabled')).toBeVisible()
            } else {
                // Without a database the operations answer 503 and the page says so.
                await expect(frame.locator('output')).toContainText('could not be read')
            }
            equal(await frame.locator('html').evaluate(() => globalThis.origin), 'null')
            const src = await page.locator('#monitoring-app').getAttribute('src')
            if (!src) throw new Error('The installed app document is missing')
            equal((await page.request.get(new URL(src, host.url).href)).status(), 403)

            // Requests the host cannot serialize are answered as failed and never keep a slot.
            const answers = await frame.locator('html').evaluate(async () => {
                const { port, binding } = (
                    globalThis as unknown as { appSession: { port: MessagePort; binding: object } }
                ).appSession
                const cycle: Record<string, unknown> = {}
                cycle.self = cycle
                const answered = new Set<string>()
                port.addEventListener(
                    'message',
                    ({ data }: MessageEvent<{ requestId?: string }>) => {
                        if (data.requestId?.startsWith('cycle-')) answered.add(data.requestId)
                    },
                )
                const ids = Array.from({ length: 10 }, (_, index) => 'cycle-' + index)
                for (const requestId of ids) {
                    port.postMessage({
                        ...binding,
                        type: 'apiRequest',
                        requestId,
                        operationId: 'get-overview',
                        idempotencyKey: 'key-' + requestId,
                        payload: cycle,
                    })
                }
                for (let wait = 0; wait < 40 && answered.size < ids.length; wait += 1) {
                    await new Promise((resolve) => setTimeout(resolve, 50))
                }
                return answered.size
            })
            equal(answers, 10, 'Every request with an unserializable payload gets an answer')

            await page.selectOption('#theme', 'dark')
            // The document language follows the copy the app renders, not the host locale.
            await page.selectOption('#locale', 'fr-FR')
            await expect(frame.locator('html')).toHaveAttribute('data-theme', 'dark')
            await expect(frame.locator('html')).toHaveAttribute('lang', 'fr')
            await page.selectOption('#locale', 'ja')
            await expect(frame.locator('html')).toHaveAttribute('lang', 'en')
            await page.selectOption('#locale', 'de')
            await expect(frame.locator('html')).toHaveAttribute('lang', 'de')
            if (database) await expect(frame.getByText('Monitoring deaktiviert')).toBeVisible()

            await page.getByRole('button', { name: 'Replace app' }).click()
            await expect(page.locator('body')).toHaveAttribute('data-generation', '2')
            // The new document starts light and English, so only a handshake applies the context.
            await expect(frame.locator('html')).toHaveAttribute('data-theme', 'dark')
            await expect(frame.locator('html')).toHaveAttribute('lang', 'de')
            await expect(frame.getByRole('heading', { name: 'Monitoring' })).toBeVisible()

            // A page kept for Back and Forward keeps its bridge, which still delivers context.
            await page.evaluate(() => {
                dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
                dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
            })
            await page.selectOption('#theme', 'light')
            await expect(frame.locator('html')).toHaveAttribute('data-theme', 'light')

            // A frame that never announces itself is not closed silently: the host offers a reload.
            let blockScript = true
            await page.route('**/app.js', (route) =>
                blockScript ? route.abort() : route.fallback(),
            )
            await page.getByRole('button', { name: 'Replace app' }).click()
            const failure = page.locator('#bridge-failed')
            await expect(failure).toBeVisible({ timeout: 9_000 })
            await expect(page.locator('#monitoring-app')).toHaveCount(0)
            blockScript = false
            await failure.getByRole('button', { name: 'Reload app' }).click()
            await expect(failure).toBeHidden()
            await expect(page.locator('body')).toHaveAttribute('data-generation', '4')
            // The reloaded frame renders English first, so wait for the retained German context.
            await expect(frame.locator('html')).toHaveAttribute('lang', 'de')
            await expect(frame.getByRole('heading', { name: 'Monitoring' })).toBeVisible()
            await expect(frame.locator('html')).toHaveAttribute('data-theme', 'light')
            equal(external.length, 0, 'The packaged UI made an external request')
            equal(errors.length, 0, errors.join('\n'))
            console.log('Packaged Monitoring passed the sandboxed browser smoke')
        } finally {
            await browser.close()
        }
    } finally {
        await host.stop()
    }
} finally {
    if (database) await dropDevDatabase(database, databaseName)
    await rm(dataDirectory, { recursive: true, force: true })
}
