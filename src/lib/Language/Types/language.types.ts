import type en from '../Locales/en.json'

export type Language = 'en' | 'de' | 'es' | 'fr' | 'it' | 'nl' | 'pl' | 'pt'

export type Messages = typeof en

/** Every dotted path to a message, for example `hostMonitoring.states.healthy`. */
type MessagePaths<T, Prefix extends string = ''> = {
    [Key in keyof T & string]: T[Key] extends string
        ? `${Prefix}${Key}`
        : MessagePaths<T[Key], `${Prefix}${Key}.`>
}[keyof T & string]

export type TranslationKey = MessagePaths<Messages>

export type TranslationValues = Readonly<Record<string, string | number>>

export type Translate = (key: TranslationKey, values?: TranslationValues) => string
