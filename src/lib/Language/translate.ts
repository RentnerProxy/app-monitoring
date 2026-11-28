import de from './Locales/de.json'
import en from './Locales/en.json'
import es from './Locales/es.json'
import fr from './Locales/fr.json'
import it from './Locales/it.json'
import nl from './Locales/nl.json'
import pl from './Locales/pl.json'
import pt from './Locales/pt.json'
import type {
    Language,
    Messages,
    Translate,
    TranslationKey,
    TranslationValues,
} from './Types/language.types.ts'

/** The platform's languages. Every locale file has the keys of the English one. */
export const locales: Readonly<Record<Language, Messages>> = { en, de, es, fr, it, nl, pl, pt }

function isLanguage(value: string): value is Language {
    return Object.hasOwn(locales, value)
}

/** The language of a host locale such as `de-DE`: its primary subtag when supported, else English. */
export function resolveLanguage(locale: string | undefined): Language {
    const primary = locale?.split('-')[0]?.toLowerCase() ?? ''
    return isLanguage(primary) ? primary : 'en'
}

/** The locale that formats dates and numbers: the host locale when Intl knows it, else the language. */
export function formattingLocale(locale: string | undefined, language: Language) {
    if (!locale) return language
    try {
        return Intl.DateTimeFormat.supportedLocalesOf([locale]).length > 0 ? locale : language
    } catch {
        return language
    }
}

function lookup(messages: Messages, key: TranslationKey): string | undefined {
    let node: unknown = messages
    for (const part of key.split('.')) {
        if (node === null || typeof node !== 'object' || !Object.hasOwn(node, part)) return
        node = (node as Record<string, unknown>)[part]
    }
    return typeof node === 'string' ? node : undefined
}

/** Translate with `{{name}}` placeholders; numbers are formatted for the locale. */
export function createTranslator(language: Language, locale: string): Translate {
    const numbers = new Intl.NumberFormat(locale)
    return (key: TranslationKey, values?: TranslationValues) => {
        const message = lookup(locales[language], key) ?? lookup(locales.en, key) ?? key
        if (!values) return message
        return message.replace(/\{\{(\w+)\}\}/gu, (placeholder, name: string) => {
            const value = values[name]
            if (value === undefined) return placeholder
            return typeof value === 'number' ? numbers.format(value) : value
        })
    }
}
