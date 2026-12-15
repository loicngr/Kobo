import { CODEX_MODELS } from '../../../../../shared/codex-models.js'
import type { EngineCapabilities } from '../types.js'

export const CODEX_CAPABILITIES: EngineCapabilities = {
  models: CODEX_MODELS.map((m) => ({ id: m.id, label: m.label })),
  effortLevels: [
    { id: 'auto', label: 'Auto' },
    { id: 'none', label: 'None' },
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra High' },
    { id: 'max', label: 'Maximum' },
    { id: 'ultra', label: 'Ultra' },
    { id: 'persistent', label: 'Persistent' },
  ],
  permissionModes: ['plan', 'bypass', 'strict', 'interactive'],
  supportsResume: true,
  supportsMcp: true,
  supportsLiveSteering: true,
  supportsReadOnly: true,
  supportsSkills: false,
  supportsSubagents: true,
  supportsQuotaStatus: true,
}
