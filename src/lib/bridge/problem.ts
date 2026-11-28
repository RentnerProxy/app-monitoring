import { isRecord } from '@/lib/guards.ts'

/**
 * A failed app operation as the host answers it: the platform's problem status and code. The
 * platform maps an app's own error statuses onto its generic codes (409 becomes `conflict`, 404
 * becomes `notFound`), so callers decide by status, not by the app's own codes.
 */
export class AppProblem extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        title: string,
    ) {
        super(title)
        this.name = 'AppProblem'
    }
}

/** The problem of an `apiResult` the host refused, or undefined when it is not one. */
export function readProblem(value: unknown): AppProblem | undefined {
    if (
        !isRecord(value) ||
        typeof value.status !== 'number' ||
        !Number.isInteger(value.status) ||
        value.status < 400 ||
        value.status > 599 ||
        typeof value.code !== 'string' ||
        typeof value.title !== 'string'
    )
        return
    return new AppProblem(value.status, value.code, value.title)
}

/** The bridge had no answer: no session, a timeout or a result it could not read. */
export function unavailableProblem() {
    return new AppProblem(503, 'unavailable', 'App operation unavailable')
}

export function hasProblemStatus(error: unknown, status: number) {
    return error instanceof AppProblem && error.status === status
}
