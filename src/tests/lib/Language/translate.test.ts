import { expect, test } from 'bun:test'

import {
    createTranslator,
    formattingLocale,
    locales,
    resolveLanguage,
} from '../../../lib/Language/translate.ts'

function entries(value: unknown, prefix = ''): [string, string][] {
    if (typeof value === 'string') return [[prefix, value]]
    if (value === null || typeof value !== 'object') return []
    return Object.entries(value).flatMap(([key, child]) =>
        entries(child, prefix ? `${prefix}.${key}` : key),
    )
}

const placeholders = (message: string) =>
    [...message.matchAll(/\{\{(\w+)\}\}/gu)].map((match) => match[1]).toSorted()

test('A host locale picks its language, anything else English', () => {
    expect(resolveLanguage('de-DE')).toBe('de')
    expect(resolveLanguage('DE')).toBe('de')
    expect(resolveLanguage('pt-BR')).toBe('pt')
    expect(resolveLanguage('fr')).toBe('fr')
    expect(resolveLanguage('ja-JP')).toBe('en')
    expect(resolveLanguage(undefined)).toBe('en')
    expect(formattingLocale('de-CH', 'de')).toBe('de-CH')
    expect(formattingLocale(undefined, 'pl')).toBe('pl')
})

test('Every language has the keys and placeholders of English, and no empty message', () => {
    const english = new Map(entries(locales.en))
    expect(Object.keys(locales).toSorted()).toEqual([
        'de',
        'en',
        'es',
        'fr',
        'it',
        'nl',
        'pl',
        'pt',
    ])
    for (const [language, messages] of Object.entries(locales)) {
        const translated = new Map(entries(messages))
        expect([...translated.keys()].toSorted(), language).toEqual([...english.keys()].toSorted())
        for (const [key, message] of translated) {
            expect(message.trim().length, `${language} ${key}`).toBeGreaterThan(0)
            expect(placeholders(message), `${language} ${key}`).toEqual(
                placeholders(english.get(key) ?? ''),
            )
        }
    }
})

test('The app keys use real diacritics where the language has them', () => {
    expect(locales.de.monitoring.backToHosts).toBe('Alle Hosts')
    expect(locales.de.monitoring.timeoutTooHigh).toContain('höchstens')
    expect(locales.fr.monitoring.currentState).toBe('État actuel')
    expect(locales.es.monitoring.timeoutTooHigh).toContain('máximo')
    expect(locales.pl.monitoring.hostsLoading).toBe('Wczytywanie hostów…')
    expect(locales.pt.monitoring.dateTo).toBe('Até')
    for (const messages of Object.values(locales)) {
        // No ASCII stand-ins such as "ae" for "ä" or "..." for the ellipsis.
        expect(JSON.stringify(messages.monitoring)).not.toContain('...')
    }
})

test('Messages fill their placeholders and format numbers for the locale', () => {
    const german = createTranslator('de', 'de-DE')
    expect(german('monitoring.fieldRange', { min: 30, max: 86_400 })).toBe(
        'Gib eine ganze Zahl von 30 bis 86.400 ein.',
    )
    expect(german('hostMonitoring.open', { name: 'app.example.net' })).toBe(
        'Monitoring für app.example.net öffnen',
    )
    const english = createTranslator('en', 'en-US')
    expect(english('monitoring.timeoutTooHigh', { max: 8_000 })).toContain('8,000 ms')
    expect(english('hostMonitoring.states.healthy')).toBe('Healthy')
})
