import { equal } from 'node:assert/strict'
import { isAbsolute } from 'node:path'

import { chromium, expect, type FrameLocator, type Page } from '@playwright/test'

import { startDevHost } from '../../../scripts/dev/host.ts'

// The UI flows of the Monitoring app in Chromium, against the fixture operations of the local
// Platform stub: the same sandboxed frame, bridge and problems as the platform, without a backend.
const [uiDirectory] = Bun.argv.slice(2)
if (!uiDirectory || !isAbsolute(uiDirectory)) {
    throw new Error('Expected the absolute directory of the built UI')
}
// Locally, an installed Chrome or Edge can stand in for the Playwright build: `chrome` or `msedge`.
const channel = process.env.PLAYWRIGHT_CHANNEL

const host = await startDevHost({ uiDirectory, fixtures: true })
try {
    const browser = await chromium.launch({ timeout: 10_000, ...(channel && { channel }) })
    try {
        const page = await browser.newPage({
            serviceWorkers: 'block',
            viewport: { width: 1100, height: 900 },
        })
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

        await navigationOpensHost(frame)
        await tabsFollowTheKeyboard(frame)
        await overviewShowsHistory(page, frame)
        await filtersAndOlderChecks(frame)
        await saveWithConflict(page, frame)
        await timeoutAboveTheProbeDeadline(frame)
        await readOnlyFromKeys(page, frame)
        await keysChangeWhileOpen(page, frame)
        await readOnlyAfterRefusedSave(page, frame)
        await hostTabShowsItsHost(page, frame)
        await localeSwitch(page, frame)
        await noAccess(page, frame)

        equal(external.length, 0, 'The UI made an external request: ' + external.join(', '))
        equal(errors.length, 0, errors.join('\n'))
        console.log('The Monitoring UI passed its browser flows')
    } finally {
        await browser.close()
    }
} finally {
    await host.stop()
}

async function openHost(frame: FrameLocator, hostname: string) {
    await frame.getByRole('button', { name: `Open monitoring for ${hostname}` }).click()
    await expect(frame.getByRole('heading', { level: 1, name: hostname })).toBeVisible()
}

async function backToHosts(frame: FrameLocator) {
    await frame.getByRole('button', { name: 'All hosts' }).click()
    await expect(frame.getByRole('heading', { name: 'Monitoring' })).toBeVisible()
}

async function navigationOpensHost(frame: FrameLocator) {
    await expect(frame.getByRole('heading', { name: 'Monitoring' })).toBeVisible({
        timeout: 10_000,
    })
    await expect(frame.getByText('3 of 5 hosts monitored, 2 healthy, 1 unhealthy')).toBeVisible()
    await expect(frame.getByRole('row', { name: /off\.example\.net/u })).toContainText(
        'Monitoring disabled',
    )
    await openHost(frame, 'app.example.net')
    const state = frame.getByRole('definition').first()
    await expect(state).toContainText('Healthy')
}

async function tabsFollowTheKeyboard(frame: FrameLocator) {
    const overview = frame.getByRole('tab', { name: 'Overview' })
    const settings = frame.getByRole('tab', { name: 'Settings' })
    await expect(overview).toHaveAttribute('aria-selected', 'true')
    await overview.focus()
    await overview.press('ArrowRight')
    await expect(settings).toHaveAttribute('aria-selected', 'true')
    await expect(settings).toBeFocused()
    await expect(frame.getByRole('tabpanel', { name: 'Settings' })).toBeVisible()
    await settings.press('ArrowLeft')
    await expect(overview).toBeFocused()
    await overview.press('End')
    await expect(settings).toHaveAttribute('aria-selected', 'true')
    await settings.press('Home')
    await expect(overview).toHaveAttribute('aria-selected', 'true')
    await expect(overview).toHaveAttribute('tabindex', '0')
    await expect(settings).toHaveAttribute('tabindex', '-1')
}

async function overviewShowsHistory(page: Page, frame: FrameLocator) {
    await expect(frame.locator('svg[aria-roledescription="chart"]')).toHaveAttribute(
        'aria-label',
        'Response duration',
    )
    const strip = frame.getByRole('list', { name: 'Recent checks' })
    await expect(strip.getByRole('listitem')).toHaveCount(40)
    const newest = strip.getByRole('button').last()
    const tooltip = frame.getByRole('tooltip').filter({ visible: true })
    await newest.hover()
    await expect(tooltip).toContainText('ms')
    // The pointer can move onto the tooltip, and Escape hides it without moving pointer or focus.
    await tooltip.hover()
    await expect(tooltip).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(tooltip).toHaveCount(0)
    await frame.getByRole('heading', { name: 'Incidents' }).hover()
    const previous = strip.getByRole('button').nth(-2)
    await previous.focus()
    await expect(tooltip).toHaveCount(1)
    await previous.press('Escape')
    await expect(tooltip).toHaveCount(0)
    await expect(previous).toBeFocused()
    const incidents = frame.getByRole('region', { name: 'Incidents' })
    await expect(incidents).toContainText('Upstream timed out')
    await expect(incidents).toContainText('Recovered')
}

async function filtersAndOlderChecks(frame: FrameLocator) {
    const checks = frame.getByRole('region', { name: 'Recent checks' })
    await expect(checks).toContainText('100 checks loaded')
    await checks.getByRole('button', { name: 'Load older checks' }).click()
    await expect(checks).toContainText('200 checks loaded')
    await checks.getByRole('button', { name: 'Load older checks' }).click()
    await expect(checks).toContainText('260 checks loaded')
    await expect(checks.getByRole('button', { name: 'Load older checks' })).toHaveCount(0)
    await expect(checks).toContainText('Page 1 of 26')

    // The status and the period go to the server; the table starts over with their checks.
    const panel = frame.getByRole('tabpanel', { name: 'Overview' })
    await panel.getByRole('combobox', { name: 'Status' }).first().selectOption('unhealthy')
    await expect(checks).toContainText('6 checks loaded')
    await expect(checks.locator('tbody tr')).toHaveCount(6)
    await expect(checks.locator('tbody')).not.toContainText('Healthy')
    await panel.getByRole('combobox', { name: 'Status' }).first().selectOption('all')
    await panel.getByRole('combobox', { name: 'Period' }).selectOption('hour')
    await expect(checks).toContainText(/(59|60|61) checks loaded/u)
    // Back to recent checks: the pages loaded before come from the cache and refresh.
    await panel.getByRole('combobox', { name: 'Period' }).selectOption('recent')
    await expect(checks).toContainText('260 checks loaded')

    // Search and column filters work on the loaded checks.
    await checks.getByRole('searchbox').fill('503')
    await expect(checks.locator('tbody tr')).toHaveCount(1)
    await expect(checks.locator('tbody tr')).toContainText('Unexpected HTTP status')
    await checks.getByRole('button', { name: /^Filters/u }).click()
    await checks.getByRole('combobox', { name: 'HTTP status' }).selectOption('missing')
    await expect(checks).toContainText('No matching checks')
    await checks.getByRole('button', { name: 'Reset filters' }).click()
    await expect(checks.getByRole('searchbox')).toHaveValue('')
    await expect(checks.locator('tbody tr')).toHaveCount(10)
    await checks.getByRole('combobox', { name: 'HTTP status' }).selectOption('missing')
    await expect(checks.locator('tbody tr').first()).toContainText('Unknown')
    await checks.getByRole('combobox', { name: 'HTTP status' }).selectOption('')
    await checks.getByRole('button', { name: /^Filters/u }).click()
    // Numbers sort the largest first, like the platform table, then the other way.
    const duration = checks.locator('thead th').nth(2)
    await checks.getByRole('button', { name: 'Sort by Duration' }).click()
    await expect(duration).toHaveAttribute('aria-sort', 'descending')
    await checks.getByRole('button', { name: 'Sort by Duration' }).click()
    await expect(duration).toHaveAttribute('aria-sort', 'ascending')
    await expect(checks.locator('tbody tr').first()).toContainText('20 ms')
}

async function saveWithConflict(page: Page, frame: FrameLocator) {
    await frame.getByRole('tab', { name: 'Settings' }).click()
    const interval = frame.getByLabel('Interval (seconds)')
    const save = frame.getByRole('button', { name: 'Save changes' })
    await expect(interval).toHaveValue('60')
    await expect(save).toBeDisabled()
    await interval.fill('75')
    await expect(frame.getByText('Unsaved changes', { exact: true })).toBeVisible()
    await expect(save).toBeEnabled()

    // Another user saves first: the save answers 409 and the newer policy is a conflict.
    const touch = page.getByRole('button', { name: 'Change policy elsewhere' })
    await touch.click()
    await expect(touch).toHaveAttribute('data-changed', 'true')
    // A poll may have brought the newer policy first; then the draft is in conflict already.
    if (await save.isEnabled()) await save.click()
    await expect(frame.getByText('Settings changed. Your draft is preserved.')).toBeVisible()
    await expect(interval).toHaveValue('75')
    await expect(save).toBeDisabled()
    await frame.getByRole('button', { name: 'Discard changes' }).click()
    await expect(interval).toHaveValue('90')
    await expect(frame.getByText('Unsaved changes', { exact: true })).toHaveCount(0)

    await interval.fill('75')
    await save.click()
    await expect(frame.getByText('Monitoring settings saved.')).toBeVisible()
    await expect(frame.getByText('Unsaved changes', { exact: true })).toHaveCount(0)
    await expect(interval).toHaveValue('75')
    await expect(save).toBeDisabled()
    await frame.getByRole('tab', { name: 'Overview' }).click()
    await backToHosts(frame)
}

async function timeoutAboveTheProbeDeadline(frame: FrameLocator) {
    await openHost(frame, 'legacy.example.net')
    await frame.getByRole('tab', { name: 'Settings' }).click()
    const timeout = frame.getByLabel('Timeout (milliseconds)')
    await expect(timeout).toHaveValue('10000')
    await expect(timeout).toHaveAttribute('aria-invalid', 'true')
    const advice = frame.getByText('The app waits at most 8,000 ms per check.', { exact: false })
    await expect(advice).toBeVisible()
    await frame.getByLabel('Interval (seconds)').fill('120')
    await expect(frame.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    await timeout.fill('8000')
    await expect(advice).toHaveCount(0)
    await expect(frame.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    await frame.getByRole('button', { name: 'Discard changes' }).click()
    await frame.getByRole('tab', { name: 'Overview' }).click()
    await backToHosts(frame)
}

/** The calls the stub served, by operation. */
async function calls(page: Page, operationId: string) {
    const counts: unknown = JSON.parse(
        (await page.locator('body').getAttribute('data-calls')) ?? '{}',
    )
    const count =
        counts !== null && typeof counts === 'object'
            ? (counts as Record<string, unknown>)[operationId]
            : undefined
    return typeof count === 'number' ? count : 0
}

async function readOnlyFromKeys(page: Page, frame: FrameLocator) {
    // The keys of UI bridge 1.2.0 hold no monitoring-write: read-only from the first render.
    const saves = await calls(page, 'save-host-policy')
    await page.selectOption('#permissions', 'read')
    await openHost(frame, 'down.example.net')
    await frame.getByRole('tab', { name: 'Settings' }).click()
    await expect(
        frame.getByText('You can view these settings, but you may not change them.'),
    ).toBeVisible()
    const settings = frame.getByRole('tabpanel', { name: 'Settings' })
    await expect(settings.getByRole('definition').first()).toHaveText('60')
    await expect(settings.getByRole('spinbutton')).toHaveCount(0)
    await expect(frame.getByRole('button', { name: 'Save changes' })).toHaveCount(0)
    await frame.getByRole('tab', { name: 'Overview' }).click()
    await backToHosts(frame)
    await openHost(frame, 'off.example.net')
    await expect(frame.getByText('Monitoring has not been configured.').first()).toBeVisible()
    await expect(frame.getByRole('button', { name: 'Configure monitoring' })).toHaveCount(0)
    await backToHosts(frame)
    equal(await calls(page, 'save-host-policy'), saves, 'A read-only user saved')
    await page.selectOption('#permissions', 'write')
}

async function keysChangeWhileOpen(page: Page, frame: FrameLocator) {
    await openHost(frame, 'down.example.net')
    await frame.getByRole('tab', { name: 'Settings' }).click()
    const interval = frame.getByLabel('Interval (seconds)')
    const revoked = frame.getByText(
        'Your permission to change the monitoring settings was removed.',
        { exact: false },
    )
    await interval.fill('300')
    await expect(frame.getByText('Unsaved changes', { exact: true })).toBeVisible()
    // Write access goes away while the draft is dirty: the draft is discarded, and the user told.
    await page.selectOption('#permissions', 'read')
    await expect(revoked).toBeVisible()
    await expect(frame.getByRole('button', { name: 'Save changes' })).toHaveCount(0)
    await expect(frame.getByText('Unsaved changes', { exact: true })).toHaveCount(0)
    // Back with write access, the form shows the stored settings again.
    await page.selectOption('#permissions', 'write')
    await expect(interval).toHaveValue('60')
    await expect(frame.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    // Read and write go away together while the draft is dirty: the denial, and the notice too.
    await expect(revoked).toHaveCount(0, { timeout: 20_000 })
    await interval.fill('240')
    await expect(frame.getByText('Unsaved changes', { exact: true })).toBeVisible()
    await page.selectOption('#permissions', 'none')
    await expect(frame.getByText('You do not have permission to view monitoring.')).toBeVisible()
    await expect(revoked).toBeVisible()
    await page.selectOption('#permissions', 'write')
    await expect(frame.getByRole('tab', { name: 'Settings' })).toBeVisible()
    await frame.getByRole('tab', { name: 'Overview' }).click()
    await backToHosts(frame)
}

async function readOnlyAfterRefusedSave(page: Page, frame: FrameLocator) {
    // A host without keys (older than UI bridge 1.2.0): the UI learns from the platform's 403.
    await page.locator('#send-keys').uncheck()
    await page.selectOption('#permissions', 'read')
    await openHost(frame, 'down.example.net')
    await frame.getByRole('tab', { name: 'Settings' }).click()
    await frame.getByLabel('Interval (seconds)').fill('300')
    await frame.getByRole('button', { name: 'Save changes' }).click()
    await expect(
        frame.getByText('You are not allowed to change the monitoring settings.'),
    ).toBeVisible()
    await expect(
        frame.getByText('You can view these settings, but you may not change them.'),
    ).toBeVisible()
    await expect(frame.getByRole('button', { name: 'Save changes' })).toHaveCount(0)
    await frame.getByRole('tab', { name: 'Overview' }).click()
    await backToHosts(frame)
    await page.locator('#send-keys').check()
    await page.selectOption('#permissions', 'write')
}

async function hostTabShowsItsHost(page: Page, frame: FrameLocator) {
    await page.selectOption('#slot', 'proxyHostTab')
    await page.fill('#host-id', 'host-down')
    await page.locator('#host-id').press('Enter')
    await expect(frame.getByRole('heading', { level: 1, name: 'down.example.net' })).toBeVisible()
    await expect(frame.getByRole('button', { name: 'All hosts' })).toHaveCount(0)
    await expect(frame.getByRole('region', { name: 'Incidents' })).toContainText('Open')
    await expect(frame.getByRole('definition').first()).toContainText('Unhealthy')

    // A host without an exact domain cannot be monitored, and the tab says so.
    await page.fill('#host-id', 'host-wild')
    await page.locator('#host-id').press('Enter')
    await frame.getByRole('button', { name: 'Configure monitoring' }).click()
    await expect(frame.getByRole('tab', { name: 'Settings' })).toHaveAttribute(
        'aria-selected',
        'true',
    )
    await expect(
        frame.getByText('This host has no exact domain eligible for monitoring.', { exact: false }),
    ).toBeVisible()

    await page.fill('#host-id', 'Not a host')
    await page.locator('#host-id').press('Enter')
    await expect(frame.getByText('No valid proxy host was passed to this tab.')).toBeVisible()
    await page.fill('#host-id', 'host-app')
    await page.locator('#host-id').press('Enter')
    await expect(frame.getByRole('heading', { level: 1, name: 'app.example.net' })).toBeVisible()
}

async function localeSwitch(page: Page, frame: FrameLocator) {
    await page.selectOption('#locale', 'de')
    await expect(frame.locator('html')).toHaveAttribute('lang', 'de')
    await expect(frame.getByRole('tab', { name: 'Übersicht' })).toBeVisible()
    await expect(frame.getByRole('tab', { name: 'Einstellungen' })).toBeVisible()
    await expect(frame.getByRole('region', { name: 'Ausfälle' })).toBeVisible()
    await page.selectOption('#locale', 'pl')
    await expect(frame.locator('html')).toHaveAttribute('lang', 'pl')
    await expect(frame.getByRole('tab', { name: 'Ustawienia' })).toBeVisible()
    // A language without copy falls back to English.
    await page.selectOption('#locale', 'ja')
    await expect(frame.locator('html')).toHaveAttribute('lang', 'en')
    await expect(frame.getByRole('tab', { name: 'Settings' })).toBeVisible()
    await page.selectOption('#locale', 'en')
}

async function noAccess(page: Page, frame: FrameLocator) {
    // Keys without monitoring-read: the denial shows up front and no operation is called.
    const denial = frame.getByText('You do not have permission to view monitoring.')
    await page.selectOption('#permissions', 'none')
    await expect(denial).toBeVisible()
    const before = await page.locator('body').getAttribute('data-app-rpcs')
    await page.getByRole('button', { name: 'Replace app' }).click()
    await expect(denial).toBeVisible()
    await page.selectOption('#slot', 'navigation')
    await expect(denial).toBeVisible()
    await expect(frame.getByRole('table')).toHaveCount(0)
    const after = await page.locator('body').getAttribute('data-app-rpcs')
    equal(after, before, 'A user without access called the app')
    await page.selectOption('#permissions', 'write')
    await expect(frame.getByRole('row', { name: /app\.example\.net/u })).toBeVisible()
}
