import { expect, test } from 'bun:test'

import en from '../../../lib/Language/Locales/en.json'
import { classifyProbeOutcome, type ProbeOutcome } from '../../../lib/monitoring/classify.ts'
import { MONITORING_DEFAULTS } from '../../../lib/monitoring/config.ts'
import {
    draftSettings,
    draftValues,
    eligibleDomains,
    emptyDraft,
    followPolicy,
    isDraftDirty,
    isDraftValid,
    reduceDraft,
    savableRange,
    startingSettings,
    validateDraft,
} from '../../../lib/monitoring/policy-form.ts'
import type { PolicyDraft } from '../../../lib/monitoring/Types/policy-form.types.ts'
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

const owner = 'session:host-app'

function synced(version: string | null, overrides: Partial<PolicyView['settings']> = {}) {
    return reduceDraft(emptyDraft(), { type: 'sync', owner, view: view(version, overrides) })
}

function edit(draft: PolicyDraft, value: string) {
    return reduceDraft(draft, { type: 'edit', field: 'intervalSeconds', value })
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
    const imported = synced('v1', { timeoutMs: 10_000 })
    expect(imported.values.timeoutMs).toBe('10000')
    expect(isDraftDirty(imported)).toBe(false)
    expect(isDraftValid(imported.values, domains)).toBe(false)
    const lowered = reduceDraft(imported, { type: 'edit', field: 'timeoutMs', value: '8000' })
    expect(isDraftValid(lowered.values, domains)).toBe(true)
    expect(draftSettings(lowered.values).timeoutMs).toBe(8_000)
})

test('A valid draft becomes the settings of the save', () => {
    const draft = reduceDraft(synced('v1'), {
        type: 'edit',
        field: 'domain',
        value: 'www.example.net',
    })
    expect(draftSettings(edit(draft, ' 90 ').values)).toEqual({
        ...settings,
        domain: 'www.example.net',
        intervalSeconds: 90,
    })
})

test('The first policy starts a ready draft with its version as the base of a save', () => {
    const draft = synced('v1')
    expect(draft).toMatchObject({ owner, baseVersion: 'v1', ready: true, conflict: false })
    expect(isDraftDirty(draft)).toBe(false)
    expect(synced(null)).toMatchObject({ baseVersion: null, ready: true })
    // Nothing can be edited before a policy arrived.
    expect(edit(emptyDraft(), '90')).toEqual(emptyDraft())
})

test('A clean draft adopts a newer policy, the same policy changes nothing', () => {
    const draft = synced('v1')
    expect(reduceDraft(draft, { type: 'sync', owner, view: view('v1') })).toBe(draft)
    const newer = reduceDraft(draft, {
        type: 'sync',
        owner,
        view: view('v2', { intervalSeconds: 90 }),
    })
    expect(newer).toMatchObject({ baseVersion: 'v2', conflict: false })
    expect(newer.values.intervalSeconds).toBe('90')
})

test('A policy that changed under a dirty draft is a conflict until the draft is discarded', () => {
    const dirty = edit(synced('v1'), '90')
    expect(isDraftDirty(dirty)).toBe(true)
    expect(reduceDraft(dirty, { type: 'sync', owner, view: view('v1') })).toBe(dirty)
    const conflict = reduceDraft(dirty, {
        type: 'sync',
        owner,
        view: view('v2', { timeoutMs: 5_000 }),
    })
    expect(conflict).toMatchObject({ conflict: true, baseVersion: 'v1' })
    // The edits and the version they started from stay; a later poll changes nothing.
    expect(conflict.values.intervalSeconds).toBe('90')
    expect(reduceDraft(conflict, { type: 'sync', owner, view: view('v3') })).toBe(conflict)
    const discarded = reduceDraft(conflict, {
        type: 'discard',
        view: view('v3', { timeoutMs: 5_000 }),
    })
    expect(discarded).toMatchObject({ conflict: false, baseVersion: 'v3' })
    expect(discarded.values.timeoutMs).toBe('5000')
    expect(isDraftDirty(discarded)).toBe(false)
})

test('A saved policy resets the draft to the saved values and version', () => {
    const saved = reduceDraft(edit(synced('v1'), '90'), {
        type: 'saved',
        owner,
        view: view('v2', { intervalSeconds: 90 }),
    })
    expect(saved).toMatchObject({ baseVersion: 'v2', conflict: false })
    expect(isDraftDirty(saved)).toBe(false)
    // The saved answer and the next poll are the same version: no conflict.
    expect(
        reduceDraft(saved, { type: 'sync', owner, view: view('v2', { intervalSeconds: 90 }) }),
    ).toBe(saved)
})

test('A save that finishes after the session changed leaves the newer draft alone', () => {
    // The draft now belongs to a new session, and the user edited it there.
    const newer = edit(
        reduceDraft(synced('v1'), { type: 'sync', owner: 'next:host-app', view: view('v2') }),
        '120',
    )
    const late = reduceDraft(newer, {
        type: 'saved',
        owner,
        view: view('v3', { timeoutMs: 5_000 }),
    })
    expect(late).toBe(newer)
    expect(late.values.intervalSeconds).toBe('120')
    expect(late.baseVersion).toBe('v2')
})

test('Another host or session starts a new draft, a denied read erases it', () => {
    const dirty = edit(synced('v1'), '90')
    const other = reduceDraft(dirty, {
        type: 'sync',
        owner: 'session:host-other',
        view: view('v7'),
    })
    expect(other).toMatchObject({ owner: 'session:host-other', baseVersion: 'v7', conflict: false })
    expect(isDraftDirty(other)).toBe(false)
    expect(reduceDraft(dirty, { type: 'clear' })).toEqual(emptyDraft())
    const empty = emptyDraft()
    expect(reduceDraft(empty, { type: 'clear' })).toBe(empty)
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

function follow(
    draft: PolicyDraft,
    access: { denied: boolean; writable: boolean },
    version: string | null = 'v1',
) {
    return followPolicy(draft, { owner, view: view(version), ...access })
}

test('A dirty draft that loses write access is discarded and counted once', () => {
    const dirty = edit(synced('v1'), '90')
    const revoked = follow(dirty, { denied: false, writable: false })
    expect(revoked.revocations).toBe(1)
    expect(isDraftDirty(revoked)).toBe(false)
    expect(revoked.values.intervalSeconds).toBe(String(settings.intervalSeconds))
    // The next renders without write access change nothing more.
    expect(follow(revoked, { denied: false, writable: false })).toBe(revoked)
    // A clean draft has nothing to discard.
    const clean = synced('v1')
    expect(follow(clean, { denied: false, writable: false })).toBe(clean)
})

test('Losing read and write together still counts the discarded draft', () => {
    const dirty = edit(synced('v1'), '90')
    const gone = follow(dirty, { denied: true, writable: false })
    expect(gone.revocations).toBe(1)
    expect(gone.owner).toBeNull()
    expect(gone.values).toEqual(emptyDraft().values)
    // Losing only read erases the draft without a discard notice.
    expect(follow(dirty, { denied: true, writable: true }).revocations).toBe(0)
    // Read and write back: a new draft, and the count stays.
    expect(follow(gone, { denied: false, writable: true })).toMatchObject({
        ready: true,
        revocations: 1,
    })
})
