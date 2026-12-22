// Every model surfaced in the create-workspace selector carries i18n keys
// for its label and description. This test pins the catalogue contents and
// makes sure a model can't be added without its five translations.
import { describe, expect, it } from 'vitest'
import { CODEX_MODELS } from '../../../shared/codex-models'
import { MISTRAL_MODELS } from '../../../shared/mistral-models'
import { CLAUDE_MODELS } from '../../../shared/models'
import { effortOptionsForModel } from '../constants/efforts'
import de from '../i18n/de'
import en from '../i18n/en'
import es from '../i18n/es'
import fr from '../i18n/fr'
import itLocale from '../i18n/it'

const locales = { en, fr, de, es, it: itLocale } as const

describe('Codex model catalogue', () => {
  it('lists only the current Codex models in the CLI order', () => {
    const ids = CODEX_MODELS.map((m) => m.id)
    expect(ids).toEqual([
      'auto',
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
    ])
  })
})

describe('Claude model catalogue', () => {
  it('lists only the current Claude and specialized models', () => {
    const ids = CLAUDE_MODELS.map((m) => m.id)
    expect(ids).toEqual([
      'auto',
      'claude-fable-5-2',
      'claude-mythos-5-2',
      'claude-fable-5-1',
      'claude-mythos-5-1',
      'claude-mythos-5',
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-haiku-4-5-20251001',
      'claude-sonnet-5',
      'claude-opus-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
    ])
  })
})

describe('model i18n keys', () => {
  const models = [...CLAUDE_MODELS, ...CODEX_MODELS, ...MISTRAL_MODELS]

  it.each(Object.entries(locales))('locale %s translates every model label and description', (_name, messages) => {
    const dictionary = messages as Record<string, string>
    const missing = models.flatMap((m) => [m.i18nLabelKey, m.i18nDescriptionKey]).filter((key) => !dictionary[key])
    expect(missing).toEqual([])
  })
})

it('keeps native Vibe auto copy separate from Claude auto', () => {
  expect(MISTRAL_MODELS[0]?.i18nDescriptionKey).toBe('model.mistralAutoDescription')
})

it('offers the persistent reasoning level only for GPT-6.3 Astra', () => {
  const levels = (model: string) => effortOptionsForModel('codex', model).map((option) => option.value)
  expect(levels('gpt-6.3-astra')).toEqual(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
  expect(levels('gpt-6.2-astra')).not.toContain('persistent')
  expect(levels('gpt-5.5')).not.toContain('persistent')
  expect(levels('custom-model')).not.toContain('persistent')
})

it.each(['gpt-6.2-sol', 'gpt-6.2-astra'])('offers the CLI reasoning levels for %s', (model) => {
  expect(effortOptionsForModel('codex', model).map((option) => option.value)).toEqual([
    'auto',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
  ])
})
