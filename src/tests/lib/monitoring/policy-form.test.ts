import { expect, test } from 'bun:test'

import en from '../../../lib/Language/Locales/en.json'
import { classifyProbeOutcome, type ProbeOutcome } from '../../../lib/monitoring/classify.ts'
import { MONITORING_DEFAULTS } from '../../../lib/monitoring/config.ts'
import {
    draftSettings,
    draftValues,
    eligibleDomains,
    savableRange,
    startingSettings,
    validateDraft,
} from '../../../lib/monitoring/policy-form.ts'
import type { HostPolicyView, PolicyView } from '../../../lib/monitoring/Types/views.types.ts'

const domains = ['app.example.net', '*.example.net', 'www.example.net']
const settings = { ...MONITORING_DEFAULTS, domain: 'app.example.net', enabled: true }

function view(version: string | null, overrides: Partial<PolicyView['settings']> = {}) {
    const policy: PolicyView | null =
        version === null
            ? null
            : {
                  id: 'policy',
                  version,
                  settings: { ...settings, ...overrides },
                  state: 'healthy',
                  availability: 'healthy',
                  lastCheckedAt: null,
                  lastOutcome: null,
                  lastCode: null,
                  lastDurationMs: null,
                  lastHttpStatus: null,
                  nextCheckAt: null,
              }
    return {
        hostId: 'host-app',
        hostname: 'app.example.net',
        domains,
        policy,
        defaults: MONITORING_DEFAULTS,
    } satisfies HostPolicyView
}


test('Only exact domains can be monitored, never a wildcard', () => {
    expect(eligibleDomains(domains)).toEqual(['app.example.net', 'www.example.net'])
    expect(eligibleDomains(['*.example.net', 'Upper.example.net', 'bad_.example.net'])).toEqual([])
})

test('A host without a policy starts from the defaults and its first exact domain', () => {
    expect(startingSettings(view(null))).toEqual({
        ...MONITORING_DEFAULTS,
        domain: 'app.example.net',
    })
    expect(startingSettings({ ...view(null), domains: ['*.example.net'] }).domain).toBe('')
})

test('Every number must be a whole number in its range', () => {
    const values = draftValues(settings)
    expect(validateDraft(values, domains)).toEqual({})
    expect(validateDraft({ ...values, intervalSeconds: '29' }, domains)).toEqual({
        intervalSeconds: { kind: 'range', min: 30, max: 86_400 },
    })
    for (const value of ['', '1.5', '-3', 'abc', '600 0']) {
        expect(
            validateDraft({ ...values, failureThreshold: value }, domains).failureThreshold,
        ).toEqual({ kind: 'range', min: 1, max: 20 })
    }
    expect(validateDraft({ ...values, expectedStatus: ' 204 ' }, domains)).toEqual({})
    expect(validateDraft({ ...values, domain: '*.example.net' }, domains)).toEqual({
        domain: { kind: 'domain' },
    })
})

test('A save accepts at most 8,000 ms, though a stored policy may hold up to 10,000 ms', () => {
    expect(savableRange('timeoutMs')).toEqual([1_000, 8_000])
    const values = draftValues(settings)
    expect(validateDraft({ ...values, timeoutMs: '8000' }, domains)).toEqual({})
    for (const timeoutMs of ['8001', '10000', '12000']) {
        expect(validateDraft({ ...values, timeoutMs }, domains)).toEqual({
            timeoutMs: { kind: 'timeoutTooHigh', max: 8_000 },
        })
    }
    expect(validateDraft({ ...values, timeoutMs: '999' }, domains)).toEqual({
        timeoutMs: { kind: 'range', min: 1_000, max: 8_000 },
    })
    // An imported policy with 10,000 ms loads as is and asks to lower the timeout, unedited.
    const imported = draftValues(startingSettings(view('v1', { timeoutMs: 10_000 })))
    expect(imported.timeoutMs).toBe('10000')
    expect(validateDraft(imported, domains).timeoutMs?.kind).toBe('timeoutTooHigh')
    expect(draftSettings({ ...imported, timeoutMs: '8000' }).timeoutMs).toBe(8_000)
})

test('A valid draft becomes the settings of the save', () => {
    const values = draftValues(startingSettings(view('v1')))
    expect(
        draftSettings({ ...values, domain: 'www.example.net', intervalSeconds: ' 90 ' }),
    ).toEqual({
        ...settings,
        domain: 'www.example.net',
        intervalSeconds: 90,
    })
})

const probe = (httpStatus: number): ProbeOutcome => ({
    outcome: 'probed',
    hostId: 'host-1',
    domain: 'app.example.net',
    probeRevision: 'a'.repeat(64),
    durationMs: 10,
    httpStatus,
    failure: null,
})

test('The expected status hint says what the classification does', () => {
    expect(en.hostMonitoring.expectedStatusHint).toContain('200–399')
    // The default 200 accepts 200 to 399, redirects included.
    for (const status of [200, 204, 301, 399]) {
        expect(classifyProbeOutcome(probe(status), 200)?.status).toBe('healthy')
    }
    for (const status of [199, 400, 503]) {
        expect(classifyProbeOutcome(probe(status), 200)?.status).toBe('unhealthy')
    }
    // Any other value requires an exact match.
    expect(classifyProbeOutcome(probe(204), 204)?.status).toBe('healthy')
    expect(classifyProbeOutcome(probe(200), 204)?.status).toBe('unhealthy')
    expect(classifyProbeOutcome(probe(301), 302)?.status).toBe('unhealthy')
})
