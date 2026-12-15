import type { AgentModel } from './models.js'

/**
 * Codex model catalogue — kept in sync with the official roster published at
 * developers.openai.com/codex/models. The Codex CLI accepts arbitrary strings
 * in `--model`, so power users can still pin a model not listed here by
 * editing the workspace `model` field directly. This list reflects the
 * recommended set surfaced in the create-workspace selector.
 *
 * Availability can vary by account and authentication method. The CLI owns
 * the actual model resolution; the catalogue only offers named choices.
 */
export const CODEX_MODELS: readonly AgentModel[] = [
  {
    id: 'auto',
    label: 'Auto',
    i18nLabelKey: 'model.auto',
    i18nDescriptionKey: 'model.autoDescription',
  },
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    i18nLabelKey: 'model.gpt63astra',
    i18nDescriptionKey: 'model.gpt63astraDescription',
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    i18nLabelKey: 'model.gpt62sol',
    i18nDescriptionKey: 'model.gpt62solDescription',
  },
  {
    id: 'gpt-6.2-astra',
    label: 'GPT-6.2 Astra',
    i18nLabelKey: 'model.gpt62astra',
    i18nDescriptionKey: 'model.gpt62astraDescription',
  },
  {
    id: 'gpt-6.1-sol',
    label: 'GPT-6.1 Sol',
    i18nLabelKey: 'model.gpt61sol',
    i18nDescriptionKey: 'model.gpt61solDescription',
  },
  {
    id: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    i18nLabelKey: 'model.gpt61terra',
    i18nDescriptionKey: 'model.gpt61terraDescription',
  },
  {
    id: 'gpt-6-astra',
    label: 'GPT-6 Astra',
    i18nLabelKey: 'model.gpt6astra',
    i18nDescriptionKey: 'model.gpt6astraDescription',
  },
  {
    id: 'gpt-6-sol',
    label: 'GPT-6 Sol',
    i18nLabelKey: 'model.gpt6sol',
    i18nDescriptionKey: 'model.gpt6solDescription',
  },
  {
    id: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    i18nLabelKey: 'model.gpt6luna',
    i18nDescriptionKey: 'model.gpt6lunaDescription',
  },
  {
    id: 'gpt-5.6-sol',
    label: 'GPT-5.6 Sol',
    i18nLabelKey: 'model.gpt56sol',
    i18nDescriptionKey: 'model.gpt56solDescription',
  },
  {
    id: 'gpt-5.6-terra',
    label: 'GPT-5.6 Terra',
    i18nLabelKey: 'model.gpt56terra',
    i18nDescriptionKey: 'model.gpt56terraDescription',
  },
  {
    id: 'gpt-5.6-luna',
    label: 'GPT-5.6 Luna',
    i18nLabelKey: 'model.gpt56luna',
    i18nDescriptionKey: 'model.gpt56lunaDescription',
  },
  {
    id: 'gpt-5.5',
    label: 'GPT-5.5',
    i18nLabelKey: 'model.gpt55',
    i18nDescriptionKey: 'model.gpt55Description',
  },
] as const

/** Known model-specific restrictions. Leave custom model IDs to the CLI. */
export function codexEffortAllowed(model: string | undefined, effort: string): boolean {
  // `persistent` (long-running tasks) exists only on GPT-6.3 Astra, which also needs Codex >= 0.177.
  if (model === 'gpt-6.3-astra') {
    return ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(effort)
  }
  if (effort === 'persistent') return false
  if (model === 'gpt-6.2-sol' || model === 'gpt-6.2-astra') {
    return ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)
  }
  return effort !== 'ultra' || !['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.5'].includes(model ?? '')
}
