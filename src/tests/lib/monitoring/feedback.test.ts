import { expect, test } from 'bun:test'

import { AppProblem, readProblem, unavailableProblem } from '../../../lib/bridge/problem.ts'
import {
    deniedSession,
    isAccessDenied,
    problemFeedback,
    SaveRejectedError,
} from '../../../lib/monitoring/feedback.ts'
import { InvalidResponseError } from '../../../lib/monitoring/responses.ts'

const problem = (status: number, code: string) => new AppProblem(status, code, 'title')

test('A refused host answer becomes a problem, anything else is no problem', () => {
    const read = readProblem({
        type: 'urn:rentnerproxy:problem:scopeDenied',
        title: 'App UI access is forbidden.',
        status: 403,
        code: 'scopeDenied',
        requestId: 'request-1',
    })
    expect(read).toBeInstanceOf(AppProblem)
    expect(read).toMatchObject({ status: 403, code: 'scopeDenied' })
    for (const value of [null, {}, { status: 200, code: 'ok', title: 't' }, { status: 403 }]) {
        expect(readProblem(value)).toBeUndefined()
    }
    expect(unavailableProblem()).toMatchObject({ status: 503, code: 'unavailable' })
})

test('Only a refused permission or session is a denied read', () => {
    expect(isAccessDenied(problem(403, 'scopeDenied'))).toBe(true)
    expect(isAccessDenied(problem(401, 'frameRevoked'))).toBe(true)
    expect(isAccessDenied(problem(404, 'notFound'))).toBe(false)
    expect(isAccessDenied(new Error('offline'))).toBe(false)
})

test('Every failure maps to a toast with a title and a content', () => {
    expect(problemFeedback(problem(403, 'scopeDenied'), 'save')).toEqual({
        severity: 'error',
        title: 'toast.titles.error',
        content: 'monitoring.writeDenied',
    })
    expect(problemFeedback(problem(403, 'scopeDenied'), 'load').content).toBe(
        'hostMonitoring.permissionDenied',
    )
    expect(problemFeedback(problem(404, 'notFound'), 'load').content).toBe(
        'monitoring.hostNotFound',
    )
    expect(problemFeedback(problem(400, 'invalidRequest'), 'save').content).toBe(
        'hostMonitoring.invalid',
    )
    expect(problemFeedback(problem(429, 'rateLimited'), 'save')).toEqual({
        severity: 'warning',
        title: 'toast.titles.warning',
        content: 'monitoring.rateLimited',
    })
    expect(problemFeedback(new SaveRejectedError('refused'), 'save')).toEqual({
        severity: 'error',
        title: 'toast.titles.error',
        content: 'monitoring.refused',
    })
    for (const error of [
        problem(502, 'appUnavailable'),
        problem(503, 'unavailable'),
        new InvalidResponseError('history'),
        new Error('offline'),
    ]) {
        expect(problemFeedback(error, 'save')).toEqual({
            severity: 'error',
            title: 'hostMonitoring.appUnavailable',
            content: 'hostMonitoring.saveError',
        })
        expect(problemFeedback(error, 'load').content).toBe('hostMonitoring.loadError')
    }
})

test('One denied read latches its session only, and nothing latches before a denial', () => {
    const denied = problem(403, 'scopeDenied')
    expect(deniedSession(undefined, 's1', [null, new Error('offline')])).toBeUndefined()
    // A denied history read latches the policy too: one latch for the session.
    expect(deniedSession(undefined, 's1', [null, denied])).toBe('s1')
    expect(deniedSession('s1', 's1', [null, null])).toBe('s1')
    // A new session reads again until it is denied itself.
    expect(deniedSession('s1', 's2', [null, null])).toBe('s1')
    expect(deniedSession('s1', 's2', [denied])).toBe('s2')
    expect(deniedSession(undefined, undefined, [denied])).toBeUndefined()
})
