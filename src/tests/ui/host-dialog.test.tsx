import { afterAll, afterEach, describe, expect, test } from 'bun:test'

import { registerRemoteDom, unregisterRemoteDom } from '../support/remote-dom.ts'

// The DOM must exist before the app and its UI kit elements load.
registerRemoteDom()

const { MONITORING_DEFAULTS } = await import('../../lib/monitoring/config.ts')
const { openMonitoring } = await import('../support/remote-platform.tsx')
type Platform = Awaited<ReturnType<typeof openMonitoring>>
type Answer = Parameters<typeof openMonitoring>[0]['answer']

const settings = { domain: 'app.example.net', ...MONITORING_DEFAULTS, enabled: true }

function policyView(version = 'v1', overrides: Record<string, unknown> = {}) {
    return {
        hostId: 'host-1',
        hostname: 'app.example.net',
        domains: ['app.example.net', '*.example.net', 'www.example.net'],
        policy: {
            id: 'policy-1',
            version,
            settings,
            state: 'healthy',
            availability: 'healthy',
            lastCheckedAt: '2026-06-01T11:59:55.000Z',
            lastOutcome: 'healthy',
            lastCode: 'expected_status',
            lastDurationMs: 30,
            lastHttpStatus: 200,
            nextCheckAt: '2026-06-01T12:00:55.000Z',
            ...overrides,
        },
        defaults: MONITORING_DEFAULTS,
    }
}

function sample(id: string, minute: number, status: string, durationMs: number | null) {
    return {
        id,
        checkedAt: `2026-06-01T11:${String(minute).padStart(2, '0')}:00.000Z`,
        status,
        code: status === 'healthy' ? 'expected_status' : 'upstream_unreachable',
        durationMs,
        httpStatus: durationMs === null ? null : 200,
    }
}

const history = {
    samples: [
        sample('check-3', 58, 'healthy', 30),
        sample('check-2', 57, 'unhealthy', null),
        sample('check-1', 56, 'healthy', 42),
    ],
    outages: [
        {
            id: 'outage-1',
            startedAt: '2026-06-01T11:57:00.000Z',
            detectedAt: '2026-06-01T11:57:30.000Z',
            recoveryStartedAt: null,
            recoveredAt: null,
            failureCode: 'upstream_unreachable',
            recoveryCode: null,
            closedReason: null,
            closedAt: null,
        },
    ],
    nextCursor: null as { checkedAt: string; id: string } | null,
}

/** Answers like the app: the policy, its history and saves, each overridable. */
function app(overrides: Partial<Record<string, Answer>> = {}): Answer {
    return (operationId, payload) => {
        const own = overrides[operationId]
        if (own) return own(operationId, payload)
        if (operationId === 'get-host-policy') return policyView()
        if (operationId === 'get-host-history') return history
        if (operationId === 'save-host-policy') return policyView('v2')
        return { status: 404, code: 'notFound' }
    }
}

let platform: Platform | undefined
afterEach(async () => {
    await platform?.close()
    platform = undefined
    document.body.innerHTML = ''
})

afterAll(unregisterRemoteDom)

async function open(options: Parameters<typeof openMonitoring>[0]) {
    platform = await openMonitoring(options)
    return platform
}

describe('Monitoring in the platform dialog', () => {
    test('the row action draws the host dialog: tabs, state, chart, strip, incidents and checks', async () => {
        const remote = await open({ answer: app() })
        const [dialog] = remote.all('ui-dialog')
        expect(remote.root.children).toEqual([dialog!])
        expect(dialog?.properties).toMatchObject({
            heading: 'Host monitoring',
            description: 'app.example.net, *.example.net, www.example.net',
            size: 'xl',
            height: 'tall',
        })
        const tabs = remote.find('ui-tabs')
        expect(tabs.slot).toBe('navigation')
        expect(tabs.properties.value).toBe('overview')
        expect(remote.all('ui-tab-panel').map((panel) => panel.properties.label)).toEqual([
            'Overview',
            'Settings',
        ])
        expect(remote.find('ui-badge', { label: 'Healthy' }).properties.tone).toBe('positive')
        expect(remote.find('ui-time-series-chart').properties.points).toHaveLength(3)
        const chart = remote.find('ui-time-series-chart').properties.points as { value: unknown }[]
        expect(chart.map(({ value }) => value)).toEqual([42, null, 30])
        expect(remote.find('ui-status-strip').properties).toMatchObject({
            label: 'Recent checks',
            slots: 40,
        })
        expect(remote.find('ui-data-table', { heading: 'Incidents' }).properties.rows).toEqual([
            expect.objectContaining({
                cells: expect.objectContaining({
                    state: { badge: { tone: 'negative', label: 'Open' } },
                    cause: 'Upstream unreachable',
                }),
            }),
        ])
        const checks = remote.find('ui-data-table', { heading: 'Recent checks' })
        expect(checks.properties).toMatchObject({
            description: '3 checks loaded. Search and column filters apply to these checks.',
            initialSort: { column: 'checked-at', desc: true },
            pageSize: 10,
        })
        expect(checks.properties.rows).toHaveLength(3)
        const actions = remote.find('ui-form-actions')
        expect(actions.slot).toBe('footer')
        expect(actions.properties).toMatchObject({
            form: 'monitoring-settings',
            saveLabel: 'Save changes',
            discardLabel: 'Discard changes',
            dirtyLabel: 'Unsaved changes',
            closeLabel: 'Close',
        })
        expect(remote.calls.slice(0, 2)).toEqual([
            { operationId: 'get-host-policy', payload: { hostId: 'host-1' } },
            {
                operationId: 'get-host-history',
                payload: { hostId: 'host-1', status: 'all', limit: 100 },
            },
        ])
    })

    test('the status and period filters read the history again on the server', async () => {
        const remote = await open({ answer: app() })
        await remote.emit(remote.find('ui-select', { name: 'historyStatus' }), 'change', {
            value: 'unhealthy',
        })
        expect(remote.calls.at(-1)).toEqual({
            operationId: 'get-host-history',
            payload: { hostId: 'host-1', status: 'unhealthy', limit: 100 },
        })
        await remote.emit(remote.find('ui-select', { name: 'historyPeriod' }), 'change', {
            value: 'day',
        })
        expect(remote.calls.at(-1)?.payload).toMatchObject({ status: 'unhealthy' })
        expect(typeof remote.calls.at(-1)?.payload.since).toBe('string')
    })

    test('older checks load with the cursor of the last page', async () => {
        const cursor = { checkedAt: '2026-06-01T11:56:00.000Z', id: 'check-1' }
        const remote = await open({
            answer: app({ 'get-host-history': () => ({ ...history, nextCursor: cursor }) }),
        })
        await remote.emit(remote.find('ui-button', { label: 'Load older checks' }), 'press')
        expect(remote.calls.at(-1)).toEqual({
            operationId: 'get-host-history',
            payload: { hostId: 'host-1', status: 'all', limit: 100, before: cursor },
        })
    })

    test('the settings tab saves the draft with the expected version', async () => {
        const remote = await open({ answer: app() })
        const form = remote.find('ui-form')
        expect(form.properties).toMatchObject({ id: 'monitoring-settings', version: 'v1' })
        expect(form.properties.values).toMatchObject({ domain: 'app.example.net', timeoutMs: 3000 })
        // On the overview the footer only discards and closes.
        expect(form.listeners.has('submit')).toBe(false)
        await remote.emit(remote.find('ui-tabs'), 'change', { value: 'settings' })
        expect(form.listeners.has('submit')).toBe(true)

        const values = { ...(form.properties.values as object), intervalSeconds: 90 }
        await remote.emit(form, 'change', { values, dirty: true, valid: true })
        await remote.emit(form, 'submit', { values, version: 'v1' })
        expect(remote.calls.find(({ operationId }) => operationId === 'save-host-policy')).toEqual({
            operationId: 'save-host-policy',
            payload: {
                hostId: 'host-1',
                expectedVersion: 'v1',
                settings: { ...settings, intervalSeconds: 90 },
            },
        })
        expect(remote.find('ui-form').properties.version).toBe('v2')
        expect(remote.toasts).toEqual([
            expect.objectContaining({
                tone: 'success',
                heading: 'Success',
                text: 'Monitoring settings saved.',
            }),
        ])
    })

    test('a policy that changed under the draft is a conflict until the user discards', async () => {
        let version = 'v1'
        const remote = await open({
            answer: app({
                'get-host-policy': () => policyView(version),
                'save-host-policy': () => {
                    version = 'v2'
                    return { status: 409, code: 'conflict' }
                },
            }),
        })
        await remote.emit(remote.find('ui-tabs'), 'change', { value: 'settings' })
        const form = remote.find('ui-form')
        const values = { ...(form.properties.values as object), retentionDays: 14 }
        await remote.emit(form, 'change', { values, dirty: true, valid: true })
        await remote.emit(form, 'submit', { values, version: 'v1' })
        // The draft keeps its version and the platform blocks saving it.
        expect(remote.find('ui-form').properties).toMatchObject({ version: 'v1', conflict: true })
        expect(remote.toasts).toEqual([])
        await remote.emit(form, 'change', {
            values: form.properties.values,
            dirty: false,
            valid: true,
        })
        expect(remote.find('ui-form').properties).toMatchObject({ version: 'v2', conflict: false })
    })

    test('the app names invalid fields, such as a timeout above the probe deadline', async () => {
        const remote = await open({ answer: app() })
        const form = remote.find('ui-form')
        const values = { ...(form.properties.values as object), timeoutMs: 9000 }
        await remote.emit(form, 'change', { values, dirty: true, valid: false })
        expect(
            String(remote.find('ui-number-field', { name: 'timeoutMs' }).properties.error),
        ).toContain('8,000 ms')
        expect(remote.find('ui-tab-panel', { value: 'settings' }).properties.invalid).toBe(true)
        expect(remote.find('ui-number-field', { name: 'timeoutMs' }).properties.max).toBe(8000)
    })

    test('a save the app refuses is answered with a form update and names the field', async () => {
        const removed = { ...settings, domain: 'gone.example.net' }
        const remote = await open({
            answer: app({
                'get-host-policy': () => ({
                    ...policyView('v1', { availability: 'domain_removed' }),
                    policy: { ...policyView('v1').policy, settings: removed },
                }),
            }),
        })
        await remote.emit(remote.find('ui-tabs'), 'change', { value: 'settings' })
        const form = remote.find('ui-form')
        const before = form.properties.values
        await remote.emit(form, 'submit', { values: removed, version: 'v1' })
        expect(remote.calls.map(({ operationId }) => operationId)).not.toContain('save-host-policy')
        // A new values object of the same version ends the platform's wait for the save.
        expect(remote.find('ui-form').properties.values).not.toBe(before)
        expect(remote.find('ui-form').properties).toMatchObject({ version: 'v1', conflict: false })
        expect(String(remote.find('ui-select', { name: 'domain' }).properties.error)).toContain(
            'exact domain',
        )
    })

    test('a refused save turns the dialog read-only', async () => {
        const remote = await open({
            answer: app({ 'save-host-policy': () => ({ status: 403, code: 'scopeDenied' }) }),
        })
        await remote.emit(remote.find('ui-tabs'), 'change', { value: 'settings' })
        const form = remote.find('ui-form')
        await remote.emit(form, 'submit', { values: form.properties.values, version: 'v1' })
        expect(remote.all('ui-form')).toEqual([])
        expect(remote.all('ui-form-actions')).toEqual([])
        expect(remote.toasts.at(-1)).toMatchObject({
            tone: 'error',
            text: 'You are not allowed to change the monitoring settings.',
        })
    })

    test('without the write key the settings are shown read-only', async () => {
        const remote = await open({ answer: app(), permissionKeys: ['monitoring-read'] })
        expect(remote.all('ui-form')).toEqual([])
        expect(remote.all('ui-form-actions')).toEqual([])
        expect(remote.all('ui-button').map((button) => button.properties.label)).not.toContain(
            'Configure monitoring',
        )
        const items = remote.all('ui-description-item').map((item) => item.properties.label)
        expect(items).toContain('Enable monitoring')
        expect(remote.find('ui-badge', { label: 'On' }).properties.tone).toBe('positive')
        expect(items).toContain('Interval (seconds)')
        expect(items).toContain('Domain')
        expect(remote.text()).toContain('You can view these settings, but you may not change them.')
    })

    test('without the read key nothing is read', async () => {
        const remote = await open({ answer: app(), permissionKeys: [] })
        expect(remote.calls).toEqual([])
        expect(remote.text()).toContain('You do not have permission to view monitoring.')
    })

    test('a host without a policy offers to configure it', async () => {
        const remote = await open({
            answer: app({ 'get-host-policy': () => ({ ...policyView(), policy: null }) }),
        })
        expect(remote.text()).toContain('Monitoring has not been configured.')
        await remote.emit(remote.find('ui-button', { label: 'Configure monitoring' }), 'press')
        expect(remote.find('ui-tabs').properties.value).toBe('settings')
        expect(remote.find('ui-form').properties).toMatchObject({ version: 'new' })
        await remote.emit(remote.find('ui-tabs'), 'change', { value: 'settings' })
        const form = remote.find('ui-form')
        await remote.emit(form, 'submit', { values: form.properties.values, version: 'new' })
        expect(remote.calls.at(-2)?.payload).toMatchObject({ expectedVersion: null })
    })

    test('an unknown host and a missing host say so', async () => {
        const unknown = await open({
            answer: app({ 'get-host-policy': () => ({ status: 404, code: 'notFound' }) }),
        })
        expect(unknown.text()).toContain('The app does not know this proxy host.')
        await unknown.close()
        platform = undefined
        const missing = await open({ answer: app(), hostId: null })
        expect(missing.text()).toContain('No valid proxy host was passed to this tab.')
        expect(missing.calls).toEqual([])
    })

    test('the dialog follows the platform language', async () => {
        const remote = await open({ answer: app(), locale: 'de-DE' })
        expect(remote.find('ui-dialog').properties.heading).toBe('Host-Überwachung')
        expect(remote.find('ui-badge', { label: 'Erreichbar' })).toBeDefined()
        await remote.updateContext({ locale: 'en-GB' })
        expect(remote.find('ui-dialog').properties.heading).toBe('Host monitoring')
    })
})
