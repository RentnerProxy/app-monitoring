import { expect, test } from 'bun:test'

import app from '../../../../app.config.json'
import { uiAccess } from '../../../lib/monitoring/access.ts'

test('The keys of the manifest decide what the UI shows', () => {
    expect(app.permissions).toEqual(['monitoring-read', 'monitoring-write'])
    expect(uiAccess(['monitoring-read', 'monitoring-write'])).toEqual({
        known: true,
        read: true,
        write: true,
    })
    expect(uiAccess(['monitoring-read'])).toEqual({ known: true, read: true, write: false })
    expect(uiAccess(['monitoring-write'])).toEqual({ known: true, read: false, write: true })
    expect(uiAccess([])).toEqual({ known: true, read: false, write: false })
    // Keys of other apps or future keys of this app grant nothing here.
    expect(uiAccess(['monitoring-admin'])).toEqual({ known: true, read: false, write: false })
})

test('Without keys from the host, the UI offers everything and learns from a 403', () => {
    expect(uiAccess(undefined)).toEqual({ known: false, read: true, write: true })
})
