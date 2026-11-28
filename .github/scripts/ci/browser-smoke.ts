import { equal } from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { chromium, expect } from '@playwright/test'

import { startDevHost } from '../../../scripts/dev/host.ts'

const [packageDirectory] = Bun.argv.slice(2)
if (!packageDirectory || !isAbsolute(packageDirectory)) {
    throw new Error('Expected the absolute extracted package directory')
}

const dataDirectory = await mkdtemp(join(tmpdir(), 'monitoring-browser-'))
try {
    const host = await startDevHost({
        uiDirectory: join(packageDirectory, 'ui'),
        executable: join(packageDirectory, 'bin/app'),
        dataDirectory,
    })
    try {
        const browser = await chromium.launch({ timeout: 10_000 })
        try {
            const page = await browser.newPage({ serviceWorkers: 'block' })
            page.setDefaultTimeout(8_000)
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
            equal(await frame.locator('html').evaluate(() => globalThis.origin), 'null')
            const src = await page.locator('#monitoring-app').getAttribute('src')
            if (!src) throw new Error('The installed app document is missing')
            equal((await page.request.get(new URL(src, host.url).href)).status(), 403)

            await page.selectOption('#theme', 'dark')
            await page.selectOption('#locale', 'de')
            await expect(frame.locator('html')).toHaveAttribute('data-theme', 'dark')
            await expect(frame.locator('html')).toHaveAttribute('lang', 'de')

            await page.getByRole('button', { name: 'Replace app' }).click()
            await expect(page.locator('body')).toHaveAttribute('data-generation', '2')
            await expect(frame.getByRole('heading', { name: 'Monitoring' })).toBeVisible()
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
    await rm(dataDirectory, { recursive: true, force: true })
}
