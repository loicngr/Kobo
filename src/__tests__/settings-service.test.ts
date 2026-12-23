import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_AGNOSTIC_AUTO_LOOP_REVIEW_GATE,
  LEGACY_AGNOSTIC_REVIEW_TEMPLATE,
  LEGACY_CI_FIX_PROMPT_TEMPLATE,
} from '../server/services/legacy-public-prompts.js'
import * as networkSessions from '../server/services/network-session-service.js'
import type { GlobalSettings, ProjectSettings, Settings } from '../server/services/settings-service.js'
import {
  _setSettingsPath,
  DEFAULT_BRANCH_PREFIXES,
  DEFAULT_FINALIZATION_PROMPT,
  deleteProject,
  exportConfigBundle,
  getEffectiveFinalization,
  getEffectiveSettings,
  getGlobalSettings,
  getProjectSettings,
  getSettings,
  importConfigBundle,
  listProjects,
  redactGlobalSecrets,
  runSettingsMigrations,
  SETTINGS_SCHEMA_VERSION,
  sanitizeBranchPrefixes,
  updateGlobalSettings,
  updateNetworkAccessSettings,
  upsertProject,
} from '../server/services/settings-service.js'
import { MASKED_SECRET } from '../shared/consts.js'
import { DEFAULT_MEMORY_LIMITS } from '../shared/memory-limits.js'
import { makeGlobalSettings } from './helpers/fixtures.js'

let tmpDir: string
let settingsPath: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-settings-test-'))
  settingsPath = path.join(tmpDir, 'settings.json')
  _setSettingsPath(settingsPath)
})

afterEach(() => {
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

describe('development server admission settings', () => {
  it('serializes fresh and upgraded installations without a total limit', () => {
    expect(getGlobalSettings()).toMatchObject({ serializeDevServerStarts: true, maxRunningDevServers: 0 })
    const upgraded = runSettingsMigrations({ schemaVersion: 68, global: { editorCommand: 'keep' }, projects: [] })
    expect(upgraded.global).toMatchObject({
      serializeDevServerStarts: true,
      maxRunningDevServers: 0,
      editorCommand: 'keep',
    })
    expect(upgraded.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })

  it('persists explicit choices through reload, migration and config export/import', () => {
    const choices = { serializeDevServerStarts: false, maxRunningDevServers: 3 }
    updateGlobalSettings(choices)
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings()).toMatchObject(choices)
    expect(runSettingsMigrations({ schemaVersion: 68, global: { ...choices }, projects: [] }).global).toMatchObject(
      choices,
    )
    const bundle = exportConfigBundle([])
    updateGlobalSettings({ serializeDevServerStarts: true, maxRunningDevServers: 0 })
    importConfigBundle(bundle)
    expect(getGlobalSettings()).toMatchObject(choices)
  })

  it.each([-1, 0.5, '2', null, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid total limit %j without changing the saved choice',
    (value) => {
      updateGlobalSettings({ serializeDevServerStarts: false, maxRunningDevServers: 3 })
      updateGlobalSettings({
        maxRunningDevServers: value,
        serializeDevServerStarts: 'true',
      } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings()).toMatchObject({ serializeDevServerStarts: false, maxRunningDevServers: 3 })
      expect(
        runSettingsMigrations({
          schemaVersion: SETTINGS_SCHEMA_VERSION,
          global: { maxRunningDevServers: value },
          projects: [],
        }).global.maxRunningDevServers,
      ).toBe(0)
    },
  )
})

describe('Mistral defaults', () => {
  it('defaults fresh installations to interactive native configuration', () => {
    const global = getGlobalSettings()
    expect(global.defaultModelByEngine['mistral-vibe']).toBe('auto')
    expect(global.defaultPermissionModeByEngine['mistral-vibe']).toBe('interactive')
    expect(global.defaultPermissionModeByEngine['claude-code']).toBe('plan')
    expect(global.defaultPermissionModeByEngine.codex).toBe('plan')
  })

  it('backfills only missing Mistral keys on existing installations', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 67,
        global: {
          defaultModelByEngine: { 'claude-code': 'custom-claude', codex: 'custom-codex' },
          defaultPermissionModeByEngine: { 'claude-code': 'plan', codex: 'strict' },
        },
        projects: [],
      }),
    )
    const global = getGlobalSettings()
    expect(global.defaultModelByEngine).toEqual({
      'claude-code': 'custom-claude',
      codex: 'custom-codex',
      'mistral-vibe': 'auto',
    })
    expect(global.defaultPermissionModeByEngine).toEqual({
      'claude-code': 'plan',
      codex: 'strict',
      'mistral-vibe': 'interactive',
    })
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(saved.global.defaultPermissionModeByEngine['mistral-vibe']).toBe('interactive')
  })

  it.each(['plan', 'strict', 'bypass'])('preserves explicit Mistral overrides (%s)', (mode) => {
    const global = {
      defaultModelByEngine: { 'mistral-vibe': 'custom-native-model' },
      defaultPermissionModeByEngine: { 'mistral-vibe': mode },
    }
    const migrated = runSettingsMigrations({ schemaVersion: 67, global, projects: [] })
    expect(migrated.global.defaultModelByEngine['mistral-vibe']).toBe('custom-native-model')
    expect(migrated.global.defaultPermissionModeByEngine['mistral-vibe']).toBe(mode)
  })
})

describe('Claude automatic compaction window', () => {
  it.each([
    [undefined, 0],
    ['200000', 0],
    [50_000, 0],
    [2_000_000, 0],
    [200_000, 200_000],
  ])('defaults to Claude and migrates legacy settings safely (%s)', (value, expected) => {
    expect(getGlobalSettings().claudeAutoCompactWindow).toBe(0)
    const migrated = runSettingsMigrations({
      schemaVersion: 81,
      global: { claudeAutoCompactWindow: value, gitConventions: 'Keep this preference' },
      projects: [],
    })
    expect(migrated.global).toMatchObject({
      claudeAutoCompactWindow: expected,
      gitConventions: 'Keep this preference',
    })
  })

  it('starts without a "blocked by" property and keeps clean names', () => {
    expect(getGlobalSettings().notionBlockedByProperties).toEqual([])
    expect(
      updateGlobalSettings({ notionBlockedByProperties: [' Bloqué par ', 'Bloqué par', ''] }).notionBlockedByProperties,
    ).toEqual(['Bloqué par'])
  })

  it('accepts 0 or 100000 to 1000000 tokens and refuses what Claude would silently ignore', () => {
    for (const value of [100_000, 1_000_000, 200_000]) {
      expect(updateGlobalSettings({ claudeAutoCompactWindow: value }).claudeAutoCompactWindow).toBe(value)
    }
    for (const value of [99_999, 1_000_001, 150_000.5, -1, '300000', null]) {
      updateGlobalSettings({ claudeAutoCompactWindow: value } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings().claudeAutoCompactWindow).toBe(200_000)
    }
    expect(updateGlobalSettings({ claudeAutoCompactWindow: 0 }).claudeAutoCompactWindow).toBe(0)
  })
})

describe('agent watchdog setting', () => {
  it('defaults new installations to disabled', () => {
    expect(getGlobalSettings().agentWatchdogEnabled).toBe(false)
  })

  it.each([undefined, null, 'true', 1, false, true])('migrates legacy settings safely (%s)', (value) => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 63,
        global: { agentWatchdogEnabled: value, gitConventions: 'Keep this preference' },
        projects: [],
      }),
    )
    expect(getSettings().global.agentWatchdogEnabled).toBe(value === true)
    expect(getSettings().global.gitConventions).toBe('Keep this preference')
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(saved.global.agentWatchdogEnabled).toBe(value === true)
  })

  it('persists explicit enable/disable and rejects non-boolean updates', () => {
    updateGlobalSettings({ agentWatchdogEnabled: true })
    for (const value of ['false', 0, null]) {
      updateGlobalSettings({ agentWatchdogEnabled: value } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings().agentWatchdogEnabled).toBe(true)
    }
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().agentWatchdogEnabled).toBe(true)
    updateGlobalSettings({ agentWatchdogEnabled: false })
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().agentWatchdogEnabled).toBe(false)
  })
})

describe('immediate chat setting', () => {
  it('defaults new installations to queueing', () => {
    expect(getGlobalSettings().forceImmediateMessages).toBe(false)
  })

  it.each([undefined, null, 'true', 1, false, true])('migrates legacy settings safely (%s)', (value) => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 66,
        global: { forceImmediateMessages: value, gitConventions: 'Keep this preference' },
        projects: [],
      }),
    )
    expect(getSettings().global.forceImmediateMessages).toBe(typeof value === 'boolean' ? value : false)
    expect(getSettings().global.gitConventions).toBe('Keep this preference')
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(saved.global.forceImmediateMessages).toBe(typeof value === 'boolean' ? value : false)
  })

  it('persists explicit enable/disable and rejects non-boolean updates', () => {
    updateGlobalSettings({ forceImmediateMessages: true })
    for (const value of ['false', 0, null]) {
      updateGlobalSettings({ forceImmediateMessages: value } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings().forceImmediateMessages).toBe(true)
    }
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().forceImmediateMessages).toBe(true)
    updateGlobalSettings({ forceImmediateMessages: false })
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().forceImmediateMessages).toBe(false)
  })
})

describe('progress visibility setting', () => {
  it('defaults new installations to visible', () => {
    expect(getGlobalSettings().showProgressBars).toBe(true)
  })

  it.each([undefined, null, 'true', 1, false, true])('migrates legacy settings safely (%s)', (value) => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 64,
        global: { showProgressBars: value, gitConventions: 'Keep this preference' },
        projects: [],
      }),
    )
    expect(getSettings().global.showProgressBars).toBe(typeof value === 'boolean' ? value : true)
    expect(getSettings().global.gitConventions).toBe('Keep this preference')
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(saved.global.showProgressBars).toBe(typeof value === 'boolean' ? value : true)
  })

  it('persists explicit enable/disable and rejects non-boolean updates', () => {
    updateGlobalSettings({ showProgressBars: true })
    for (const value of ['false', 0, null]) {
      updateGlobalSettings({ showProgressBars: value } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings().showProgressBars).toBe(true)
    }
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().showProgressBars).toBe(true)
    updateGlobalSettings({ showProgressBars: false })
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().showProgressBars).toBe(false)
  })
})

describe('sprint settings', () => {
  it('enables sprints by default and preserves explicit choices during upgrades', () => {
    expect(getGlobalSettings().sprintsEnabled).toBe(true)
    for (const value of [undefined, 'false', false, true]) {
      const upgraded = runSettingsMigrations({
        schemaVersion: 79,
        global: { sprintsEnabled: value, showProgressBars: false },
        projects: [],
      })
      expect(upgraded.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
      expect(upgraded.global).toMatchObject({ sprintsEnabled: value !== false, showProgressBars: false })
    }
  })

  it('keeps sprints disabled across unrelated saves, invalid updates, reload and export/import', () => {
    updateGlobalSettings({ sprintsEnabled: false })
    updateGlobalSettings({ showProgressBars: false })
    updateGlobalSettings({ sprintsEnabled: 'true' } as unknown as Partial<GlobalSettings>)
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings()).toMatchObject({ sprintsEnabled: false, showProgressBars: false })
    const bundle = exportConfigBundle([])
    expect(updateGlobalSettings({ sprintsEnabled: true }).sprintsEnabled).toBe(true)
    importConfigBundle(bundle)
    expect(getGlobalSettings().sprintsEnabled).toBe(false)
    const malformed = { ...bundle.settings.global, sprintsEnabled: 'true' } as unknown as GlobalSettings
    expect(() => importConfigBundle({ ...bundle, settings: { ...bundle.settings, global: malformed } })).toThrow(
      'sprintsEnabled',
    )
    expect(getGlobalSettings().sprintsEnabled).toBe(false)
  })
})

describe('shutdown dev server setting', () => {
  it('defaults new installations to stopping services', () => {
    expect(getGlobalSettings().stopDevServersOnShutdown).toBe(true)
  })

  it.each([undefined, null, 'true', 1, false, true])('migrates legacy settings safely (%s)', (value) => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 65,
        global: { stopDevServersOnShutdown: value, gitConventions: 'Keep this preference' },
        projects: [],
      }),
    )
    expect(getSettings().global.stopDevServersOnShutdown).toBe(typeof value === 'boolean' ? value : true)
    expect(getSettings().global.gitConventions).toBe('Keep this preference')
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(saved.global.stopDevServersOnShutdown).toBe(typeof value === 'boolean' ? value : true)
  })

  it('persists explicit enable/disable and rejects non-boolean updates', () => {
    updateGlobalSettings({ stopDevServersOnShutdown: true })
    for (const value of ['false', 0, null]) {
      updateGlobalSettings({ stopDevServersOnShutdown: value } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings().stopDevServersOnShutdown).toBe(true)
    }
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().stopDevServersOnShutdown).toBe(true)
    updateGlobalSettings({ stopDevServersOnShutdown: false })
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().stopDevServersOnShutdown).toBe(false)
  })
})

describe('merged PR family setting', () => {
  it('enables fresh installs, persists an explicit opt-out and exports it', () => {
    expect(getGlobalSettings().cascadeOnPrMerged).toBe(true)
    updateGlobalSettings({ cascadeOnPrMerged: false })
    updateGlobalSettings({ cascadeOnPrMerged: 'true' } as unknown as Partial<GlobalSettings>)
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().cascadeOnPrMerged).toBe(false)
    const bundle = exportConfigBundle([])
    expect(bundle.settings.global.cascadeOnPrMerged).toBe(false)
    updateGlobalSettings({ cascadeOnPrMerged: true })
    expect(getGlobalSettings().cascadeOnPrMerged).toBe(true)
    importConfigBundle(bundle)
    expect(getGlobalSettings().cascadeOnPrMerged).toBe(false)
    const malformed = {
      ...bundle,
      settings: { ...bundle.settings, global: { ...bundle.settings.global, cascadeOnPrMerged: 'false' } },
    }
    expect(() => importConfigBundle(malformed as unknown as typeof bundle)).toThrow('cascadeOnPrMerged')
    expect(getGlobalSettings().cascadeOnPrMerged).toBe(false)
  })

  it.each([undefined, false, true])('migrates a v77 installation with value %s', (value) => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 77,
        global: { cascadeOnPrMerged: value, autoPurgeOnPrMerged: false },
        projects: [],
      }),
    )
    expect(getGlobalSettings()).toMatchObject({ cascadeOnPrMerged: value ?? true, autoPurgeOnPrMerged: false })
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })
})

describe('keep .ai folder on purge setting', () => {
  it('defaults new installations to keeping the folder', () => {
    expect(getGlobalSettings().keepAiFolderOnPurge).toBe(true)
  })

  it('migrates a v74 file without the key to true and keeps other settings', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ schemaVersion: 74, global: { gitConventions: 'Keep this preference' }, projects: [] }),
    )
    expect(getSettings().global.keepAiFolderOnPurge).toBe(true)
    expect(getSettings().global.gitConventions).toBe('Keep this preference')
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })

  it('keeps an explicit false through the migration and a reload', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ schemaVersion: 74, global: { keepAiFolderOnPurge: false }, projects: [] }),
    )
    expect(getGlobalSettings().keepAiFolderOnPurge).toBe(false)
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().keepAiFolderOnPurge).toBe(false)
    expect(
      runSettingsMigrations({ schemaVersion: 74, global: { keepAiFolderOnPurge: 'x' }, projects: [] }).global
        .keepAiFolderOnPurge,
    ).toBe(true)
  })

  it('drops non-boolean patch values and exports the key', () => {
    updateGlobalSettings({ keepAiFolderOnPurge: false })
    for (const value of ['true', 1, null]) {
      updateGlobalSettings({ keepAiFolderOnPurge: value } as unknown as Partial<GlobalSettings>)
      expect(getGlobalSettings().keepAiFolderOnPurge).toBe(false)
    }
    expect(exportConfigBundle([]).settings.global.keepAiFolderOnPurge).toBe(false)
  })
})

describe('getSettings()', () => {
  it('preserves an explicitly saved Auto model instead of replacing it with the fresh-install default', () => {
    getSettings()
    updateGlobalSettings({ defaultModelByEngine: { 'claude-code': 'auto', codex: 'auto' } })
    expect(getSettings().global.defaultModelByEngine['claude-code']).toBe('auto')
    expect(getEffectiveSettings('/tmp/unspecified-project').model).toBe('auto')
  })

  it('creates default settings file when it does not exist', () => {
    expect(fs.existsSync(settingsPath)).toBe(false)
    const settings = getSettings()
    expect(fs.existsSync(settingsPath)).toBe(true)
    expect(settings.global.defaultModelByEngine['claude-code']).toBe('claude-opus-5-6')
    expect(settings.global.defaultModelByEngine.codex).toBe('gpt-6.2-sol')
    expect(settings.global.worktreesPath).toBe('.worktrees')
    expect(settings.global.notionEnabled).toBe(false)
    expect(settings.global.sentryEnabled).toBe(false)
    expect(typeof settings.global.prPromptTemplate).toBe('string')
    expect(settings.global.skillSuite).toBe('standard')
    expect(settings.global.audioNotifications).toBe(false)
    expect(settings.global.maxConcurrentAgents).toBe(2)
    expect(settings.projects).toEqual([])
  })

  it('reads existing settings file correctly', () => {
    const existing = {
      global: {
        defaultModelByEngine: { 'claude-code': 'claude-sonnet-4-6', codex: 'auto' },
        prPromptTemplate: 'my template',
      },
      projects: [
        {
          path: '/home/user/project',
          displayName: 'My Project',
          defaultSourceBranch: 'develop',
          defaultModel: 'claude-opus-4-6',
          prPromptTemplate: '',
          devServer: { startCommand: 'make dev', stopCommand: 'make stop' },
        },
      ],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2), 'utf-8')

    const settings = getSettings()
    expect(settings.global.defaultModelByEngine['claude-code']).toBe('claude-sonnet-4-6')
    expect(settings.global.prPromptTemplate).toBe('my template')
    expect(settings.projects.length).toBe(1)
    expect(settings.projects[0].path).toBe('/home/user/project')
    expect(settings.projects[0].devServer.startCommand).toBe('make dev')
  })

  it('creates a backup before overwriting with defaults when JSON is invalid', () => {
    fs.writeFileSync(settingsPath, 'not valid json }{', 'utf-8')

    getSettings()

    const files = fs.readdirSync(tmpDir)
    const backups = files.filter((f) => f.startsWith('settings.json.backup-'))
    expect(backups.length).toBe(1)
    // The new settings.json should contain valid defaults
    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
    expect(written.global.defaultModelByEngine?.['claude-code']).toBe('claude-opus-5-6')
  })

  it('restores missing global fields to defaults when schemaVersion is current', () => {
    // Simulates a settings file that was externally modified and is missing
    // standard fields like defaultModel and prPromptTemplate
    const corrupted = {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: {
        gitConventions: 'my-conventions',
        dangerouslySkipPermissions: false,
        editorCommand: 'vim',
        browserNotifications: false,
        audioNotifications: false,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        // intentionally missing: defaultModel, prPromptTemplate
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(corrupted, null, 2), 'utf-8')

    const settings = getSettings()

    // Missing fields must be restored to their defaults
    expect(settings.global.defaultModelByEngine['claude-code']).toBe('claude-opus-5-6')
    expect(typeof settings.global.prPromptTemplate).toBe('string')
    expect(settings.global.prPromptTemplate.length).toBeGreaterThan(0)
    // Existing custom values must be preserved
    expect(settings.global.gitConventions).toBe('my-conventions')
    expect(settings.global.dangerouslySkipPermissions).toBe(false)
    expect(settings.global.editorCommand).toBe('vim')
  })
})

describe('getGlobalSettings()', () => {
  it('returns global section only', () => {
    getSettings() // ensure file exists
    updateGlobalSettings({ defaultModelByEngine: { 'claude-code': 'test-model', codex: 'auto' } })

    const global = getGlobalSettings()
    expect(global.defaultModelByEngine['claude-code']).toBe('test-model')
    expect(typeof global.prPromptTemplate).toBe('string')
  })

  it('creates fresh settings with hybrid memory mode', () => {
    expect(getGlobalSettings().memoryMode).toBe('hybrid')
  })

  it('exposes terminalCommand defaulting to empty string', () => {
    const settings = getGlobalSettings()
    expect(settings.terminalCommand).toBe('')
  })
})

describe('settings caching', () => {
  it('ne relit pas le fichier a chaque appel', async () => {
    // getGlobalSettings est appele par le middleware sur chaque requete HTTP,
    // et readSettings fait existsSync + readFileSync + parse + migrations, le
    // tout de facon synchrone sur la boucle d'evenements.
    getSettings()
    const spy = vi.spyOn(fs, 'readFileSync')

    getGlobalSettings()
    getGlobalSettings()
    getGlobalSettings()

    const settingsReads = spy.mock.calls.filter((c) => String(c[0]).endsWith('settings.json'))
    expect(settingsReads.length).toBeLessThanOrEqual(1)
    spy.mockRestore()
  })

  it('rend une ecriture visible immediatement', () => {
    updateGlobalSettings({ showThinkingBlocks: false })
    expect(getGlobalSettings().showThinkingBlocks).toBe(false)
    updateGlobalSettings({ showThinkingBlocks: true })
    expect(getGlobalSettings().showThinkingBlocks).toBe(true)
  })
})

describe('redactGlobalSecrets()', () => {
  it('replaces a stored credential with the mask and leaves an unset one empty', () => {
    updateGlobalSettings({ notionMcpKey: 'ntn_real_key', sentryMcpKey: '' })

    const redacted = redactGlobalSecrets(getGlobalSettings())

    expect(redacted.notionMcpKey).toBe(MASKED_SECRET)
    expect(redacted.sentryMcpKey).toBe('')
    expect(JSON.stringify(redacted)).not.toContain('ntn_real_key')
  })

  it('leaves every non-secret setting untouched', () => {
    updateGlobalSettings({ notionMcpKey: 'ntn_real_key', showThinkingBlocks: false })

    const global = getGlobalSettings()
    const redacted = redactGlobalSecrets(global)

    expect(redacted.showThinkingBlocks).toBe(false)
    expect(redacted.defaultModelByEngine).toEqual(global.defaultModelByEngine)
  })

  it('does not mutate the settings it is handed', () => {
    updateGlobalSettings({ notionMcpKey: 'ntn_real_key' })

    const global = getGlobalSettings()
    redactGlobalSecrets(global)

    expect(global.notionMcpKey).toBe('ntn_real_key')
    expect(getGlobalSettings().notionMcpKey).toBe('ntn_real_key')
  })
})

describe('updateGlobalSettings()', () => {
  it('persists the thinking-block visibility preference', () => {
    expect(getGlobalSettings().showThinkingBlocks).toBe(true)

    const updated = updateGlobalSettings({ showThinkingBlocks: false })

    expect(updated.showThinkingBlocks).toBe(false)
    expect(getGlobalSettings().showThinkingBlocks).toBe(false)
  })

  it('keeps a stored secret when the caller echoes the mask back', () => {
    updateGlobalSettings({ notionMcpKey: 'ntn_real_key' })

    // What a client that only ever saw the masked value sends back on save.
    const updated = updateGlobalSettings({ notionMcpKey: MASKED_SECRET, sentryEnabled: false })

    expect(updated.notionMcpKey).toBe('ntn_real_key')
    expect(getGlobalSettings().notionMcpKey).toBe('ntn_real_key')
    expect(updated.sentryEnabled).toBe(false)
  })

  it('keeps a stored secret when the mask was partly edited', () => {
    // The field shows the mask; a stray Backspace leaves seven bullets, which
    // is not the sentinel and would otherwise be written as the new token,
    // silently breaking the integration much later.
    updateGlobalSettings({ notionMcpKey: 'ntn_real_key' })

    expect(updateGlobalSettings({ notionMcpKey: '•••••••' }).notionMcpKey).toBe('ntn_real_key')
    expect(updateGlobalSettings({ notionMcpKey: '•' }).notionMcpKey).toBe('ntn_real_key')
  })

  it('still writes a new secret and still clears one on an empty value', () => {
    updateGlobalSettings({ notionMcpKey: 'ntn_first' })
    expect(updateGlobalSettings({ notionMcpKey: 'ntn_second' }).notionMcpKey).toBe('ntn_second')
    expect(updateGlobalSettings({ notionMcpKey: '' }).notionMcpKey).toBe('')
  })

  it('persists global Notion and Sentry integration switches', () => {
    const updated = updateGlobalSettings({ notionEnabled: false, sentryEnabled: false })

    expect(updated.notionEnabled).toBe(false)
    expect(updated.sentryEnabled).toBe(false)
    expect(getGlobalSettings()).toMatchObject({ notionEnabled: false, sentryEnabled: false })
  })
  it('patches only specified fields', () => {
    getSettings() // ensure defaults
    updateGlobalSettings({ prPromptTemplate: 'new template' })

    const global = getGlobalSettings()
    expect(global.defaultModelByEngine['claude-code']).toBe('claude-opus-5-6') // unchanged
    expect(global.prPromptTemplate).toBe('new template') // updated
  })

  it('patches multiple fields at once', () => {
    getSettings()
    const updated = updateGlobalSettings({
      defaultModelByEngine: { 'claude-code': 'opus', codex: 'auto' },
      prPromptTemplate: 'tmpl',
      notionMcpKey: 'notion',
      sentryMcpKey: 'sentry',
    })
    expect(updated.defaultModelByEngine['claude-code']).toBe('opus')
    expect(updated.prPromptTemplate).toBe('tmpl')
    expect(updated.notionMcpKey).toBe('notion')
    expect(updated.sentryMcpKey).toBe('sentry')
  })

  it('persists the global worktrees path verbatim after trimming', () => {
    getSettings()
    updateGlobalSettings({ worktreesPath: '  $HOME/kobo/worktress  ' })

    const global = getGlobalSettings()
    expect(global.worktreesPath).toBe('$HOME/kobo/worktress')
  })

  it('rejects a blank worktrees path and keeps the previous value', () => {
    getSettings()
    updateGlobalSettings({ worktreesPath: '$HOME/kobo/worktrees' })

    expect(() => updateGlobalSettings({ worktreesPath: '   ' })).toThrow(/required/)
    expect(getGlobalSettings().worktreesPath).toBe('$HOME/kobo/worktrees')
  })

  it('creates the global worktrees directory when an absolute path is saved', () => {
    getSettings()
    const worktreesRoot = path.join(tmpDir, 'missing', 'worktrees')

    updateGlobalSettings({ worktreesPath: worktreesRoot })

    expect(fs.statSync(worktreesRoot).isDirectory()).toBe(true)
    expect(getGlobalSettings().worktreesPath).toBe(worktreesRoot)
  })

  it('rejects unsafe worktrees paths and keeps the previous value', () => {
    getSettings()
    updateGlobalSettings({ worktreesPath: '$HOME/kobo/worktrees' })

    expect(() => updateGlobalSettings({ worktreesPath: '../outside' })).toThrow(/parent directory traversal/)
    expect(getGlobalSettings().worktreesPath).toBe('$HOME/kobo/worktrees')
  })

  it('accepts an explicit retention window and refuses an out-of-range one', () => {
    expect(getGlobalSettings().wsEventsRetentionDays).toBe(0)

    updateGlobalSettings({ wsEventsRetentionDays: 30, wsEventsKeepPerWorkspace: 5000 } as Partial<GlobalSettings>)
    expect(getGlobalSettings().wsEventsRetentionDays).toBe(30)

    updateGlobalSettings({ wsEventsRetentionDays: -5 } as Partial<GlobalSettings>)
    expect(getGlobalSettings().wsEventsRetentionDays).toBe(30)

    updateGlobalSettings({ wsEventsRetentionDays: 4_000 } as Partial<GlobalSettings>)
    expect(getGlobalSettings().wsEventsRetentionDays).toBe(30)

    // 0 is a first-class value — "never delete anything" — not an error.
    updateGlobalSettings({ wsEventsRetentionDays: 0 } as Partial<GlobalSettings>)
    expect(getGlobalSettings().wsEventsRetentionDays).toBe(0)
  })
})

describe('upsertProject()', () => {
  it('adds a new project', () => {
    getSettings()
    const project = upsertProject('/home/user/new-project', {
      displayName: 'New Project',
      defaultSourceBranch: 'main',
    })

    expect(project.path).toBe('/home/user/new-project')
    expect(project.displayName).toBe('New Project')
    expect(project.defaultSourceBranch).toBe('main')
    expect(project.defaultModel).toBe('')
    expect(project.prPromptTemplate).toBe('')
    expect(project.devServer.startCommand).toBe('')
    expect(project.devServer.stopCommand).toBe('')

    // Verify it's persisted
    const projects = listProjects()
    expect(projects.length).toBe(1)
    expect(projects[0].path).toBe('/home/user/new-project')
  })

  it('updates existing project (matched by path)', () => {
    getSettings()
    upsertProject('/home/user/project', {
      displayName: 'Original',
      defaultSourceBranch: 'main',
    })

    const updated = upsertProject('/home/user/project', {
      displayName: 'Updated',
      defaultModel: 'claude-opus-4-6',
    })

    expect(updated.path).toBe('/home/user/project')
    expect(updated.displayName).toBe('Updated')
    expect(updated.defaultModel).toBe('claude-opus-4-6')
    expect(updated.defaultSourceBranch).toBe('main') // preserved

    const projects = listProjects()
    expect(projects.length).toBe(1) // still one project
  })

  it('defaults taskPromptTemplate to an empty string on a new project', () => {
    getSettings()
    const project = upsertProject('/tmp/task-prompt-default', { displayName: 'P' })
    expect(project.taskPromptTemplate).toBe('')
  })

  it('round-trips taskPromptTemplate via upsertProject + getProjectSettings', () => {
    getSettings()
    upsertProject('/tmp/task-prompt', { taskPromptTemplate: 'Describe the bug, steps, expected.' })
    const got = getProjectSettings('/tmp/task-prompt')
    expect(got?.taskPromptTemplate).toBe('Describe the bug, steps, expected.')
  })

  it('round-trips e2e settings via upsertProject + getProjectSettings', () => {
    getSettings()
    upsertProject('/tmp/p1', {
      e2e: { framework: 'playwright', skill: 'pw-tester', prompt: 'use page-object' },
    })
    const got = getProjectSettings('/tmp/p1')
    expect(got?.e2e).toEqual({ framework: 'playwright', skill: 'pw-tester', prompt: 'use page-object' })
  })

  it('returns the default e2e shape when the field is absent', () => {
    getSettings()
    upsertProject('/tmp/p2', { displayName: 'No E2E' })
    const got = getProjectSettings('/tmp/p2')
    expect(got?.e2e).toEqual({ framework: '', skill: '', prompt: '' })
  })

  it('drops unknown sub-keys inside e2e', () => {
    getSettings()
    upsertProject('/tmp/p3', {
      e2e: {
        framework: 'cypress',
        skill: 'cy',
        prompt: 'go',
        // @ts-expect-error - unknown sub-key
        malicious: 'value',
      },
    })
    const got = getProjectSettings('/tmp/p3')
    expect(got?.e2e).toEqual({ framework: 'cypress', skill: 'cy', prompt: 'go' })
    expect((got?.e2e as Record<string, unknown> | undefined)?.malicious).toBeUndefined()
  })

  it('round-trips finalization settings via upsertProject + getProjectSettings', () => {
    getSettings()
    upsertProject('/tmp/p-finalization-1', {
      finalization: { prompt: 'Run lint, typecheck, tests.' },
    })
    const got = getProjectSettings('/tmp/p-finalization-1')
    expect(got?.finalization).toEqual({ prompt: 'Run lint, typecheck, tests.' })
  })

  it('defaults the project finalization prompt to empty (inherits global) when absent', () => {
    getSettings()
    upsertProject('/tmp/p-finalization-2', { displayName: 'no finalization' })
    const got = getProjectSettings('/tmp/p-finalization-2')
    // Empty per-project prompt = inherit the global default via the cascade.
    expect(got?.finalization?.prompt).toBe('')
  })

  it('drops unknown sub-keys inside finalization', () => {
    getSettings()
    upsertProject('/tmp/p-finalization-3', {
      finalization: {
        prompt: 'do stuff',
        // @ts-expect-error - unknown sub-key
        malicious: 'attack',
      },
    })
    const got = getProjectSettings('/tmp/p-finalization-3')
    expect(got?.finalization).toEqual({ prompt: 'do stuff' })
    expect((got?.finalization as Record<string, unknown> | undefined)?.malicious).toBeUndefined()
  })
})

describe('getEffectiveFinalization() — project || global cascade', () => {
  it('seeds the global finalization prompt with the default (migration v38)', () => {
    getSettings()
    expect(getGlobalSettings().finalizationPrompt).toBe(DEFAULT_FINALIZATION_PROMPT)
  })

  it('falls back to the global default when the project prompt is empty', () => {
    getSettings()
    upsertProject('/tmp/p-eff-1', { finalization: { prompt: '' } })
    expect(getEffectiveFinalization('/tmp/p-eff-1')).toEqual({ prompt: DEFAULT_FINALIZATION_PROMPT })
  })

  it('uses the per-project prompt when set (overrides global)', () => {
    getSettings()
    updateGlobalSettings({ finalizationPrompt: 'GLOBAL' })
    upsertProject('/tmp/p-eff-2', { finalization: { prompt: 'PROJECT OVERRIDE' } })
    expect(getEffectiveFinalization('/tmp/p-eff-2')).toEqual({ prompt: 'PROJECT OVERRIDE' })
  })

  it('falls back to global for an unregistered project', () => {
    getSettings()
    updateGlobalSettings({ finalizationPrompt: 'GLOBAL ONLY' })
    expect(getEffectiveFinalization('/non/existent')).toEqual({ prompt: 'GLOBAL ONLY' })
  })

  it('treats a whitespace-only project prompt as empty (inherits global)', () => {
    getSettings()
    updateGlobalSettings({ finalizationPrompt: 'GLOBAL' })
    upsertProject('/tmp/p-eff-3', { finalization: { prompt: '   ' } })
    expect(getEffectiveFinalization('/tmp/p-eff-3')).toEqual({ prompt: 'GLOBAL' })
  })
})

describe('deleteProject()', () => {
  it('removes project from array', () => {
    getSettings()
    upsertProject('/home/user/a', { displayName: 'A' })
    upsertProject('/home/user/b', { displayName: 'B' })

    expect(listProjects().length).toBe(2)

    deleteProject('/home/user/a')

    const remaining = listProjects()
    expect(remaining.length).toBe(1)
    expect(remaining[0].path).toBe('/home/user/b')
  })

  it('does not throw when deleting non-existent project', () => {
    getSettings()
    expect(() => deleteProject('/non/existent')).not.toThrow()
  })
})

describe('getProjectSettings()', () => {
  it('returns null for unknown path', () => {
    getSettings()
    const result = getProjectSettings('/unknown/path')
    expect(result).toBeNull()
  })

  it('returns project when found', () => {
    getSettings()
    upsertProject('/home/user/project', { displayName: 'Test', defaultSourceBranch: 'develop' })

    const project = getProjectSettings('/home/user/project')
    expect(project).not.toBeNull()
    expect(project?.displayName).toBe('Test')
    expect(project?.defaultSourceBranch).toBe('develop')
  })
})

describe('getEffectiveSettings()', () => {
  it('merges global and project (project overrides)', () => {
    getSettings()
    updateGlobalSettings({
      defaultModelByEngine: { 'claude-code': 'global-model', codex: 'auto' },
      prPromptTemplate: 'global-template',
    })
    upsertProject('/home/user/project', {
      defaultModel: 'project-model',
      prPromptTemplate: 'project-template',
      defaultSourceBranch: 'develop',
      devServer: { startCommand: 'make dev', stopCommand: 'make stop' },
    })

    const effective = getEffectiveSettings('/home/user/project')
    expect(effective.model).toBe('project-model')
    expect(effective.prPromptTemplate).toBe('project-template')
    expect(effective.sourceBranch).toBe('develop')
    expect(effective.devServer).toEqual({ startCommand: 'make dev', stopCommand: 'make stop' })
  })

  it('falls back to global when project field is empty string', () => {
    getSettings()
    updateGlobalSettings({
      defaultModelByEngine: { 'claude-code': 'global-model', codex: 'auto' },
      prPromptTemplate: 'global-template',
    })
    upsertProject('/home/user/project', {
      defaultModel: '',
      prPromptTemplate: '',
      defaultSourceBranch: 'main',
    })

    const effective = getEffectiveSettings('/home/user/project')
    expect(effective.model).toBe('global-model')
    expect(effective.prPromptTemplate).toBe('global-template')
    expect(effective.sourceBranch).toBe('main')
  })

  it('returns globals when no project exists', () => {
    getSettings()
    updateGlobalSettings({
      defaultModelByEngine: { 'claude-code': 'global-model', codex: 'auto' },
      prPromptTemplate: 'global-template',
    })

    const effective = getEffectiveSettings('/non/existent')
    expect(effective.model).toBe('global-model')
    expect(effective.prPromptTemplate).toBe('global-template')
    expect(effective.sourceBranch).toBe('')
    expect(effective.devServer).toBeNull()
  })
})

describe('listProjects()', () => {
  it('returns all projects', () => {
    getSettings()
    upsertProject('/a', { displayName: 'A' })
    upsertProject('/b', { displayName: 'B' })
    upsertProject('/c', { displayName: 'C' })

    const projects = listProjects()
    expect(projects.length).toBe(3)
    expect(projects.map((p) => p.path)).toEqual(['/a', '/b', '/c'])
  })

  it('returns empty array when no projects', () => {
    getSettings()
    expect(listProjects()).toEqual([])
  })
})

describe('atomic write', () => {
  it('settings file is not corrupted after write', () => {
    getSettings()
    updateGlobalSettings({ defaultModelByEngine: { 'claude-code': 'test-model', codex: 'auto' } })
    upsertProject('/project', { displayName: 'Project', defaultSourceBranch: 'main' })

    // Read the raw file and verify it is valid JSON
    const raw = fs.readFileSync(settingsPath, 'utf-8')
    const parsed = JSON.parse(raw) as Settings
    expect(parsed.global.defaultModelByEngine['claude-code']).toBe('test-model')
    expect(parsed.projects.length).toBe(1)
    expect(parsed.projects[0].path).toBe('/project')

    // Verify no temp file is left behind
    expect(fs.existsSync(`${settingsPath}.tmp`)).toBe(false)
  })
})

describe('automatic settings backups', () => {
  it('revokes live credentials only after a persisted network policy change', () => {
    const revoke = vi.spyOn(networkSessions, 'revokeNetworkSessions')
    try {
      const initial = getGlobalSettings()
      updateNetworkAccessSettings({ networkAccessEnabled: initial.networkAccessEnabled })
      expect(revoke).not.toHaveBeenCalled()
      updateNetworkAccessSettings({ networkAccessToken: 'rotated-token' })
      expect(revoke).toHaveBeenCalledTimes(1)
      updateNetworkAccessSettings({ networkAccessBehindProxy: !initial.networkAccessBehindProxy })
      expect(revoke).toHaveBeenCalledTimes(2)
      updateNetworkAccessSettings({ networkAccessEnabled: !initial.networkAccessEnabled })
      expect(revoke).toHaveBeenCalledTimes(3)
    } finally {
      revoke.mockRestore()
    }
  })

  it('preserves the previous policy when writing settings fails', () => {
    const initial = { ...getGlobalSettings() }
    const revoke = vi.spyOn(networkSessions, 'revokeNetworkSessions')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('write failed')
    })
    try {
      expect(() => updateNetworkAccessSettings({ networkAccessToken: 'rejected-token' })).toThrow('write failed')
      expect(revoke).not.toHaveBeenCalled()
      expect(getGlobalSettings().networkAccessToken).toBe(initial.networkAccessToken)
    } finally {
      revoke.mockRestore()
      rename.mockRestore()
    }
  })

  it('protects settings, pre-existing temporary files and backups with private permissions', () => {
    getSettings()
    fs.chmodSync(tmpDir, 0o755)
    fs.chmodSync(settingsPath, 0o644)
    const oldBackup = path.join(tmpDir, 'settings.json.backup-legacy')
    fs.writeFileSync(oldBackup, '{"secret":"legacy"}', { mode: 0o644 })
    fs.writeFileSync(`${settingsPath}.tmp`, '', { mode: 0o644 })
    _setSettingsPath(settingsPath)
    getSettings()
    expect(fs.statSync(tmpDir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600)
    expect(fs.statSync(oldBackup).mode & 0o777).toBe(0o600)
    expect(fs.statSync(`${settingsPath}.tmp`).mode & 0o777).toBe(0o600)
    updateNetworkAccessSettings({ networkAccessToken: 'new-private-token' })
    for (const filename of fs.readdirSync(tmpDir).filter((name) => name.startsWith('settings.json'))) {
      expect(fs.statSync(path.join(tmpDir, filename)).mode & 0o777).toBe(0o600)
    }
  })

  it('creates a backup before updateGlobalSettings writes', () => {
    getSettings()
    const before = fs.readFileSync(settingsPath, 'utf-8')

    updateGlobalSettings({ defaultModelByEngine: { 'claude-code': 'claude-sonnet-4-6' } })

    const backups = fs
      .readdirSync(tmpDir)
      .filter((name) => /^settings\.json\.backup-/.test(name))
      .sort()
    expect(backups.length).toBe(1)
    const backupContent = fs.readFileSync(path.join(tmpDir, backups[0]), 'utf-8')
    expect(backupContent).toBe(before)
  })

  it('creates a backup before upsertProject writes', () => {
    getSettings()
    const before = fs.readFileSync(settingsPath, 'utf-8')

    upsertProject('/tmp/proj', { displayName: 'Proj' })

    const backups = fs
      .readdirSync(tmpDir)
      .filter((name) => /^settings\.json\.backup-/.test(name))
      .sort()
    expect(backups.length).toBe(1)
    const backupContent = fs.readFileSync(path.join(tmpDir, backups[0]), 'utf-8')
    expect(backupContent).toBe(before)
  })

  it('creates a backup before deleteProject writes', () => {
    getSettings()
    upsertProject('/tmp/a', { displayName: 'A' })
    const beforeDelete = fs.readFileSync(settingsPath, 'utf-8')

    deleteProject('/tmp/a')

    const backups = fs.readdirSync(tmpDir).filter((name) => /^settings\.json\.backup-/.test(name))
    expect(backups.length).toBeGreaterThanOrEqual(2)
    const matching = backups
      .map((name) => fs.readFileSync(path.join(tmpDir, name), 'utf-8'))
      .some((content) => content === beforeDelete)
    expect(matching).toBe(true)
  })

  it('rotates backups, keeping only the 5 most recent', () => {
    getSettings()
    // 8 updates → 8 backups created, but rotation keeps only the last 5.
    for (let i = 0; i < 8; i++) {
      updateGlobalSettings({ editorCommand: `editor-${i}` })
    }

    const backups = fs.readdirSync(tmpDir).filter((name) => /^settings\.json\.backup-/.test(name))
    expect(backups.length).toBe(5)
  })
})

describe('gitConventions', () => {
  it('includes gitConventions in GlobalSettings as a string', () => {
    const global = getGlobalSettings()
    expect(global).toHaveProperty('gitConventions')
    expect(typeof global.gitConventions).toBe('string')
  })

  it('persists gitConventions on updateGlobalSettings', () => {
    updateGlobalSettings({ gitConventions: 'my global rules' })
    const reloaded = getGlobalSettings()
    expect(reloaded.gitConventions).toBe('my global rules')
  })

  it('persists gitConventions on upsertProject', () => {
    upsertProject('/tmp/project-x', { gitConventions: 'project rules' })
    const project = getProjectSettings('/tmp/project-x')
    expect(project?.gitConventions).toBe('project rules')
  })

  it('uses project gitConventions when defined', () => {
    updateGlobalSettings({ gitConventions: 'global rules' })
    upsertProject('/tmp/project-y', { gitConventions: 'project rules' })
    const effective = getEffectiveSettings('/tmp/project-y')
    expect(effective.gitConventions).toBe('project rules')
  })

  it('falls back to global gitConventions when project is empty', () => {
    updateGlobalSettings({ gitConventions: 'global rules' })
    upsertProject('/tmp/project-z', { gitConventions: '' })
    const effective = getEffectiveSettings('/tmp/project-z')
    expect(effective.gitConventions).toBe('global rules')
  })

  it('returns global gitConventions when project not found', () => {
    updateGlobalSettings({ gitConventions: 'global rules' })
    const effective = getEffectiveSettings('/tmp/unknown-project')
    expect(effective.gitConventions).toBe('global rules')
  })

  it('rejects unknown keys via whitelist (global)', () => {
    updateGlobalSettings({ gitConventions: 'rules', foo: 'bar' } as never)
    const global = getGlobalSettings()
    expect(global.gitConventions).toBe('rules')
    expect((global as never as { foo?: string }).foo).toBeUndefined()
  })

  it('rejects unknown keys via whitelist (project)', () => {
    upsertProject('/tmp/project-w', { gitConventions: 'rules', bar: 'baz' } as never)
    const project = getProjectSettings('/tmp/project-w')
    expect(project?.gitConventions).toBe('rules')
    expect((project as never as { bar?: string }).bar).toBeUndefined()
  })

  it('persists notionMcpKey and sentryMcpKey on global settings', () => {
    updateGlobalSettings({ notionMcpKey: 'notion-prod', sentryMcpKey: 'sentry-us' })
    const global = getGlobalSettings()
    expect(global.notionMcpKey).toBe('notion-prod')
    expect(global.sentryMcpKey).toBe('sentry-us')
  })
})

describe('default prefills', () => {
  it('prefills gitConventions with a non-empty default when settings.json is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-settings-'))
    _setSettingsPath(path.join(dir, 'settings.json'))
    try {
      const global = getGlobalSettings()
      expect(global.gitConventions.length).toBeGreaterThan(0)
      expect(global.gitConventions).toContain('explicitly authorized')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prefills prPromptTemplate with a non-empty default when settings.json is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-settings-'))
    _setSettingsPath(path.join(dir, 'settings.json'))
    try {
      const global = getGlobalSettings()
      expect(global.prPromptTemplate.length).toBeGreaterThan(0)
      expect(global.prPromptTemplate).toContain('{{pr_url}}')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('runSettingsMigrations()', () => {
  it('migrates legacy (unversioned) settings to v1 and adds gitConventions', () => {
    const legacy = {
      global: { defaultModel: 'auto', prPromptTemplate: 'x' },
      projects: [{ path: '/a', displayName: 'A', defaultSourceBranch: 'main' }],
    }
    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)

    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.gitConventions).toBe('')
    expect(migrated.projects[0]?.gitConventions).toBe('')
  })

  it('v57 moves an engine still on the seeded auto onto the shipped default model', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 56,
      global: { defaultModelByEngine: { 'claude-code': 'auto', codex: 'auto' } },
      projects: [],
    })
    expect(migrated.global.defaultModelByEngine).toEqual({
      'claude-code': 'claude-sonnet-5',
      codex: 'gpt-5.6-terra',
      'mistral-vibe': 'auto',
    })
  })

  it('v57 keeps a model the user picked explicitly', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 56,
      global: { defaultModelByEngine: { 'claude-code': 'claude-opus-4-7', codex: 'auto' } },
      projects: [],
    })
    expect(migrated.global.defaultModelByEngine).toEqual({
      'claude-code': 'claude-opus-4-7',
      codex: 'gpt-5.6-terra',
      'mistral-vibe': 'auto',
    })
  })

  it('preserves saved choices even when they match old defaults and fills only missing models', () => {
    const project = { path: '/project', defaultModel: 'claude-sonnet-5-5' }
    const migrate = (claude?: string, codex?: string) =>
      runSettingsMigrations({
        schemaVersion: 76,
        global: { defaultModelByEngine: { 'claude-code': claude, codex, 'mistral-vibe': 'native-alias' } },
        projects: [project],
      })
    const upgraded = migrate('claude-sonnet-5-5', 'auto')
    expect(upgraded.global.defaultModelByEngine).toEqual({
      'claude-code': 'claude-sonnet-5-5',
      codex: 'auto',
      'mistral-vibe': 'native-alias',
    })
    expect(migrate().global.defaultModelByEngine).toEqual({
      'claude-code': 'claude-opus-5-5',
      codex: 'gpt-6.2-sol',
      'mistral-vibe': 'native-alias',
    })
    expect(upgraded.projects[0]?.defaultModel).toBe('claude-sonnet-5-5')
    expect(migrate('auto', 'gpt-6.2-astra').global.defaultModelByEngine).toEqual({
      'claude-code': 'auto',
      codex: 'gpt-6.2-astra',
      'mistral-vibe': 'native-alias',
    })
  })

  it('is a no-op when the file is already at the latest version', () => {
    const current = {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: {
        defaultModelByEngine: { 'claude-code': 'claude-opus-4-6', codex: 'auto' },
        prPromptTemplate: 'template',
        gitConventions: 'conv',
      },
      projects: [],
    }
    const migrated = runSettingsMigrations(current as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.defaultModelByEngine['claude-code']).toBe('claude-opus-4-6')
  })

  it('backfills missing global and projects fields on empty object', () => {
    const migrated = runSettingsMigrations({})
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global).toBeDefined()
    expect(migrated.projects).toEqual([])
  })

  it('v63 seeds hybrid memory mode and preserves a valid v62 choice and custom fields', () => {
    const missing = runSettingsMigrations({
      schemaVersion: 62,
      global: { customValue: 'keep' },
      projects: [{ path: '/repo', customProjectValue: 'also keep' }],
    })
    expect(missing.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(missing.global.memoryMode).toBe('hybrid')
    expect((missing.global as unknown as Record<string, unknown>).customValue).toBe('keep')
    expect((missing.projects[0] as unknown as Record<string, unknown>)?.customProjectValue).toBe('also keep')

    for (const mode of ['manual', 'automatic', 'hybrid']) {
      const preserved = runSettingsMigrations({
        schemaVersion: 62,
        global: { memoryMode: mode },
        projects: [],
      })
      expect(preserved.global.memoryMode).toBe(mode)
    }
  })

  it('normalizes unknown memory modes already present at the current schema version', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 63,
      global: { memoryMode: 'unexpected' },
      projects: [],
    })
    expect(migrated.global.memoryMode).toBe('hybrid')
  })

  it('preserves existing gitConventions string during migration', () => {
    const legacy = {
      global: { gitConventions: 'my custom rules' },
      projects: [],
    }
    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.gitConventions).toBe('my custom rules')
  })

  it('migration v10 seeds finalization.prompt on legacy projects', () => {
    const legacy = {
      schemaVersion: 9,
      global: {},
      projects: [
        {
          path: '/legacy',
          displayName: 'legacy',
          defaultSourceBranch: '',
          defaultModel: '',
          dangerouslySkipPermissions: true,
          prPromptTemplate: '',
          gitConventions: '',
          setupScript: '',
          devServer: { startCommand: '', stopCommand: '' },
          e2e: { framework: '', skill: '', prompt: '' },
          // intentionally no `finalization`
        },
      ],
    }
    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.projects[0]?.finalization?.prompt).toBeTruthy()
    expect(migrated.projects[0]?.finalization?.prompt).toContain('quality checks')
  })

  it('migration v11 seeds the default global worktrees path', () => {
    const legacy = {
      schemaVersion: 10,
      global: {},
      projects: [],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.worktreesPath).toBe('.worktrees')
  })

  it('migration v26 seeds the default branch prefixes on a legacy db', () => {
    const legacy = {
      schemaVersion: 25,
      global: {},
      projects: [],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.branchPrefixes).toEqual(DEFAULT_BRANCH_PREFIXES)
  })

  it('migration v26 preserves an existing branchPrefixes array', () => {
    const legacy = {
      schemaVersion: 25,
      global: { branchPrefixes: ['feat', 'bug'] },
      projects: [],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.branchPrefixes).toEqual(['feat', 'bug'])
  })

  it('migration v27 seeds taskPromptTemplate on legacy projects', () => {
    const legacy = {
      schemaVersion: 26,
      global: {},
      projects: [{ path: '/legacy', displayName: 'legacy' }],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.projects[0]?.taskPromptTemplate).toBe('')
  })

  it('migration v27 preserves an existing taskPromptTemplate', () => {
    const legacy = {
      schemaVersion: 26,
      global: {},
      projects: [{ path: '/legacy', taskPromptTemplate: 'keep me' }],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.projects[0]?.taskPromptTemplate).toBe('keep me')
  })

  it('migration v28 seeds cleanup script settings (global + projects)', () => {
    const legacy = {
      schemaVersion: 27,
      global: {},
      projects: [{ path: '/legacy', displayName: 'legacy' }],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.cleanupScript).toBe('')
    expect(migrated.global.cleanupScriptMode).toBe('no-tasks')
    expect(migrated.projects[0]?.cleanupScript).toBe('')
    expect(migrated.projects[0]?.cleanupScriptMode).toBe('')
  })

  it('migration v28 preserves existing cleanup script values', () => {
    const legacy = {
      schemaVersion: 27,
      global: { cleanupScript: 'global-clean', cleanupScriptMode: 'idle' },
      projects: [{ path: '/legacy', cleanupScript: 'proj-clean', cleanupScriptMode: 'no-tasks' }],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.cleanupScript).toBe('global-clean')
    expect(migrated.global.cleanupScriptMode).toBe('idle')
    expect(migrated.projects[0]?.cleanupScript).toBe('proj-clean')
    expect(migrated.projects[0]?.cleanupScriptMode).toBe('no-tasks')
  })

  it('migration v29 seeds the archive script (global + projects)', () => {
    const legacy = {
      schemaVersion: 28,
      global: {},
      projects: [{ path: '/legacy', displayName: 'legacy' }],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.archiveScript).toBe('')
    expect(migrated.projects[0]?.archiveScript).toBe('')
  })

  it('migration v29 preserves existing archive script values', () => {
    const legacy = {
      schemaVersion: 28,
      global: { archiveScript: 'global-archive' },
      projects: [{ path: '/legacy', archiveScript: 'proj-archive' }],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.archiveScript).toBe('global-archive')
    expect(migrated.projects[0]?.archiveScript).toBe('proj-archive')
  })

  it('migration v30 seeds the global setup script', () => {
    const legacy = { schemaVersion: 29, global: {}, projects: [] }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.setupScript).toBe('')
  })

  it('migration v30 preserves an existing global setup script', () => {
    const legacy = { schemaVersion: 29, global: { setupScript: 'global-setup' }, projects: [] }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.setupScript).toBe('global-setup')
  })

  it('migration v31 seeds cleanupScriptOnlyOnChanges = false', () => {
    const legacy = { schemaVersion: 30, global: {}, projects: [] }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.cleanupScriptOnlyOnChanges).toBe(false)
  })

  it('migration v31 preserves an existing cleanupScriptOnlyOnChanges value', () => {
    const legacy = { schemaVersion: 30, global: { cleanupScriptOnlyOnChanges: true }, projects: [] }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.cleanupScriptOnlyOnChanges).toBe(true)
  })

  it('migration v54 seeds retention DISABLED — the feature is opt-in', () => {
    const legacy = {
      schemaVersion: 53,
      global: {},
      projects: [],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.wsEventsRetentionDays).toBe(0)
    expect(migrated.global.wsEventsKeepPerWorkspace).toBe(0)
  })

  it('migration v54 preserves a window the user had already chosen', () => {
    const legacy = {
      schemaVersion: 53,
      global: { wsEventsRetentionDays: 45, wsEventsKeepPerWorkspace: 2000 },
      projects: [],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.wsEventsRetentionDays).toBe(45)
    expect(migrated.global.wsEventsKeepPerWorkspace).toBe(2000)
  })

  it('migration v54 falls back to disabled on a garbage value', () => {
    const legacy = {
      schemaVersion: 53,
      global: { wsEventsRetentionDays: -1, wsEventsKeepPerWorkspace: 'lots' },
      projects: [],
    }

    const migrated = runSettingsMigrations(legacy as unknown as Record<string, unknown>)
    expect(migrated.global.wsEventsRetentionDays).toBe(0)
    expect(migrated.global.wsEventsKeepPerWorkspace).toBe(0)
  })

  it('a fresh settings file is born with retention disabled, like a migrated one', () => {
    const fresh = getSettings()
    expect(fresh.global.wsEventsRetentionDays).toBe(0)
    expect(fresh.global.wsEventsKeepPerWorkspace).toBe(0)

    const migrated = runSettingsMigrations({ schemaVersion: 53, global: {}, projects: [] })
    expect(migrated.global.wsEventsRetentionDays).toBe(fresh.global.wsEventsRetentionDays)
    expect(migrated.global.wsEventsKeepPerWorkspace).toBe(fresh.global.wsEventsKeepPerWorkspace)
  })
})

describe('setup script settings', () => {
  it('fresh install seeds an empty global setup script', () => {
    expect(getGlobalSettings().setupScript).toBe('')
  })

  it('getEffectiveSettings falls back to the global setup script when the project leaves it empty', () => {
    getSettings()
    updateGlobalSettings({ setupScript: 'global-setup' })
    upsertProject('/tmp/setup-fallback', { displayName: 'P' })
    expect(getEffectiveSettings('/tmp/setup-fallback').setupScript).toBe('global-setup')
  })

  it('getEffectiveSettings lets the project setup script override the global one', () => {
    getSettings()
    updateGlobalSettings({ setupScript: 'global-setup' })
    upsertProject('/tmp/setup-override', { setupScript: 'proj-setup' })
    expect(getEffectiveSettings('/tmp/setup-override').setupScript).toBe('proj-setup')
  })

  it('getEffectiveSettings uses the global setup script for an unknown project path', () => {
    getSettings()
    updateGlobalSettings({ setupScript: 'global-setup' })
    expect(getEffectiveSettings('/tmp/setup-unknown').setupScript).toBe('global-setup')
  })
})

describe('archive script settings', () => {
  it('fresh install seeds an empty global archive script', () => {
    expect(getGlobalSettings().archiveScript).toBe('')
  })

  it('getEffectiveSettings falls back to the global archive script when the project leaves it empty', () => {
    getSettings()
    updateGlobalSettings({ archiveScript: 'global-archive' })
    upsertProject('/tmp/archive-fallback', { displayName: 'P' })
    expect(getEffectiveSettings('/tmp/archive-fallback').archiveScript).toBe('global-archive')
  })

  it('getEffectiveSettings lets the project archive script override the global one', () => {
    getSettings()
    updateGlobalSettings({ archiveScript: 'global-archive' })
    upsertProject('/tmp/archive-override', { archiveScript: 'proj-archive' })
    expect(getEffectiveSettings('/tmp/archive-override').archiveScript).toBe('proj-archive')
  })

  it('getEffectiveSettings uses the global archive script for an unknown project path', () => {
    getSettings()
    updateGlobalSettings({ archiveScript: 'global-archive' })
    expect(getEffectiveSettings('/tmp/archive-unknown').archiveScript).toBe('global-archive')
  })
})

describe('cleanup script settings', () => {
  it('fresh install seeds an empty global cleanup script in no-tasks mode', () => {
    const g = getGlobalSettings()
    expect(g.cleanupScript).toBe('')
    expect(g.cleanupScriptMode).toBe('no-tasks')
    expect(g.cleanupScriptOnlyOnChanges).toBe(false)
  })

  it('exposes cleanupScriptOnlyOnChanges through getEffectiveSettings', () => {
    getSettings()
    updateGlobalSettings({ cleanupScriptOnlyOnChanges: true })
    upsertProject('/tmp/clean-changes', { displayName: 'P' })
    expect(getEffectiveSettings('/tmp/clean-changes').cleanupScriptOnlyOnChanges).toBe(true)
    expect(getEffectiveSettings('/tmp/clean-unknown-changes').cleanupScriptOnlyOnChanges).toBe(true)
  })

  it('rejects an invalid global cleanupScriptMode and keeps the previous value', () => {
    getSettings()
    updateGlobalSettings({ cleanupScriptMode: 'idle' })
    updateGlobalSettings({ cleanupScriptMode: 'bogus' as never })
    expect(getGlobalSettings().cleanupScriptMode).toBe('idle')
  })

  it("accepts an empty project cleanupScriptMode ('' = inherit)", () => {
    getSettings()
    const p = upsertProject('/tmp/clean-inherit', { cleanupScriptMode: '' })
    expect(p.cleanupScriptMode).toBe('')
  })

  it('rejects an invalid project cleanupScriptMode', () => {
    getSettings()
    upsertProject('/tmp/clean-bad', { cleanupScriptMode: 'no-tasks' })
    upsertProject('/tmp/clean-bad', { cleanupScriptMode: 'bogus' as never })
    expect(getProjectSettings('/tmp/clean-bad')?.cleanupScriptMode).toBe('no-tasks')
  })

  it('getEffectiveSettings falls back to the global cleanup script when the project leaves it empty', () => {
    getSettings()
    updateGlobalSettings({ cleanupScript: 'global-clean', cleanupScriptMode: 'idle' })
    upsertProject('/tmp/clean-fallback', { displayName: 'P' })
    const eff = getEffectiveSettings('/tmp/clean-fallback')
    expect(eff.cleanupScript).toBe('global-clean')
    expect(eff.cleanupScriptMode).toBe('idle')
  })

  it('getEffectiveSettings lets project cleanup values override the global ones', () => {
    getSettings()
    updateGlobalSettings({ cleanupScript: 'global-clean', cleanupScriptMode: 'idle' })
    upsertProject('/tmp/clean-override', { cleanupScript: 'proj-clean', cleanupScriptMode: 'no-tasks' })
    const eff = getEffectiveSettings('/tmp/clean-override')
    expect(eff.cleanupScript).toBe('proj-clean')
    expect(eff.cleanupScriptMode).toBe('no-tasks')
  })

  it('getEffectiveSettings uses global cleanup settings for an unknown project path', () => {
    getSettings()
    updateGlobalSettings({ cleanupScript: 'global-clean', cleanupScriptMode: 'idle' })
    const eff = getEffectiveSettings('/tmp/clean-unknown')
    expect(eff.cleanupScript).toBe('global-clean')
    expect(eff.cleanupScriptMode).toBe('idle')
  })
})

describe('sanitizeBranchPrefixes()', () => {
  it('trims, strips surrounding slashes and dedupes', () => {
    expect(sanitizeBranchPrefixes(['  feature/ ', '/fix/', 'feature'])).toEqual(['feature', 'fix'])
  })

  it('drops empty, oversized and invalid entries', () => {
    expect(sanitizeBranchPrefixes(['', '   ', 'a'.repeat(51), 'has space', 'bad~char', 'up..down', 'ok'])).toEqual([
      'ok',
    ])
  })

  it('returns an empty array for non-array input', () => {
    expect(sanitizeBranchPrefixes('feature')).toEqual([])
    expect(sanitizeBranchPrefixes(undefined)).toEqual([])
  })
})

describe('updateGlobalSettings() — branchPrefixes', () => {
  it('fresh install seeds the default branch prefixes', () => {
    expect(getGlobalSettings().branchPrefixes).toEqual(DEFAULT_BRANCH_PREFIXES)
  })

  it('sanitizes the saved list (trim, strip slashes, dedupe)', () => {
    getSettings()
    const updated = updateGlobalSettings({ branchPrefixes: [' feature/ ', 'fix', 'fix', '/chore/'] })
    expect(updated.branchPrefixes).toEqual(['feature', 'fix', 'chore'])
  })

  it('keeps the previous list when the new one sanitizes to empty', () => {
    getSettings()
    updateGlobalSettings({ branchPrefixes: ['feature', 'fix'] })
    const updated = updateGlobalSettings({ branchPrefixes: ['', '   ', 'bad char'] })
    expect(updated.branchPrefixes).toEqual(['feature', 'fix'])
  })
})

describe('settings file persistence with migrations', () => {
  it('writes schemaVersion in a fresh settings.json', () => {
    getSettings() // triggers defaultSettings()
    const content = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
    expect(content.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })

  it('upgrades and persists a pre-versioned settings.json on load', () => {
    const legacy = {
      global: { defaultModel: 'auto', prPromptTemplate: 'old' },
      projects: [{ path: '/a', displayName: 'A', defaultSourceBranch: 'main' }],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy))
    const loaded = getSettings()

    expect(loaded.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(loaded.global.gitConventions).toBe('')

    // Verify it was persisted to disk (not just in-memory)
    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
    expect(onDisk.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(onDisk.global.gitConventions).toBe('')
  })

  it('does not re-write the file when already at the latest version', () => {
    getSettings() // creates file
    const mtimeBefore = fs.statSync(settingsPath).mtimeMs
    // Wait a tiny bit then re-read
    const loaded = getSettings()
    expect(loaded.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    const mtimeAfter = fs.statSync(settingsPath).mtimeMs
    expect(mtimeAfter).toBe(mtimeBefore)
  })
})

describe('exportConfigBundle()', () => {
  it('strips MCP secrets (notionMcpKey, sentryMcpKey) from exported settings', () => {
    updateGlobalSettings({ notionMcpKey: 'secret-notion', sentryMcpKey: 'secret-sentry' })
    const bundle = exportConfigBundle([])
    expect(bundle.settings.global.notionMcpKey).toBe('')
    expect(bundle.settings.global.sentryMcpKey).toBe('')
  })

  it('strips networkAccessToken from exported settings', () => {
    // networkAccessToken is not in the update allowlist — write directly to simulate a stored token
    const settings = getSettings()
    settings.global.networkAccessToken = 'secret-lan-token'
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8')
    const bundle = exportConfigBundle([])
    expect(bundle.settings.global.networkAccessToken).toBe('')
  })

  it('tags bundleVersion = 1 and includes the passed templates array', () => {
    const templates = [{ slug: 'hello', description: 'desc', content: 'hi', createdAt: '', updatedAt: '' }]
    const bundle = exportConfigBundle(templates as unknown as Array<Record<string, unknown>>)
    expect(bundle.bundleVersion).toBe(1)
    expect(bundle.templates).toEqual(templates)
    expect(bundle.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('includes per-engine maps (defaultModelByEngine, defaultPermissionModeByEngine) in the export', () => {
    updateGlobalSettings({
      defaultModelByEngine: { 'claude-code': 'claude-opus-4-7', codex: 'gpt-5-codex' },
      defaultPermissionModeByEngine: { 'claude-code': 'plan', codex: 'interactive' },
    })
    const bundle = exportConfigBundle([])
    expect(bundle.settings.global.defaultModelByEngine).toEqual({
      'claude-code': 'claude-opus-4-7',
      codex: 'gpt-5-codex',
    })
    expect(bundle.settings.global.defaultPermissionModeByEngine).toEqual({
      'claude-code': 'plan',
      codex: 'interactive',
    })
  })
})

describe('importConfigBundle()', () => {
  it('rejects a bundle without bundleVersion = 1', () => {
    expect(() => importConfigBundle({ bundleVersion: 2 } as unknown as never)).toThrow('Invalid bundle')
  })

  it('rejects a non-object payload', () => {
    expect(() => importConfigBundle(null as unknown as never)).toThrow('Invalid bundle')
  })

  it('rejects a bundle with missing settings', () => {
    expect(() => importConfigBundle({ bundleVersion: 1 } as unknown as never)).toThrow('Invalid bundle')
  })

  it('rejects a bundle when settings.global is not an object', () => {
    const bundle = { bundleVersion: 1, settings: { global: [], projects: [] } } as unknown
    expect(() => importConfigBundle(bundle as never)).toThrow('settings.global')
  })

  it('rejects a bundle when settings.projects is not an array', () => {
    const bundle = { bundleVersion: 1, settings: { global: {}, projects: 'not-an-array' } } as unknown
    expect(() => importConfigBundle(bundle as never)).toThrow('settings.projects')
  })

  it('rejects a bundle with a non-object project entry', () => {
    const bundle = { bundleVersion: 1, settings: { global: {}, projects: ['hello'] } } as unknown
    expect(() => importConfigBundle(bundle as never)).toThrow('settings.projects[0]')
  })

  it('migrates a legacy bundle (schemaVersion < 19) to the per-engine maps on import', () => {
    const legacyBundle = {
      bundleVersion: 1,
      exportedAt: '',
      settings: {
        schemaVersion: 18,
        global: {
          defaultModel: 'claude-opus-4-7',
          defaultPermissionMode: 'strict',
          dangerouslySkipPermissions: false,
          prPromptTemplate: '',
          gitConventions: '',
          editorCommand: '',
          browserNotifications: false,
          audioNotifications: false,
          notionStatusProperty: '',
          notionInProgressStatus: '',
          notionMcpKey: '',
          sentryMcpKey: '',
          tags: [],
          worktreesPath: '$HOME/kobo/worktrees',
        },
        projects: [],
      },
      templates: [],
    }
    importConfigBundle(legacyBundle as never)
    const after = getGlobalSettings()
    // v19 migration: defaultModel → defaultModelByEngine (mirrored for both engines)
    expect(after.defaultModelByEngine?.['claude-code']).toBe('claude-opus-4-7')
    expect(after.defaultModelByEngine?.codex).toBeDefined()
    // v20 migration: defaultPermissionMode → defaultPermissionModeByEngine
    expect(after.defaultPermissionModeByEngine?.['claude-code']).toBe('strict')
    expect(after.defaultPermissionModeByEngine?.codex).toBe('strict')
    expect((after as unknown as { defaultModel?: string }).defaultModel).toBeUndefined()
    expect((after as unknown as { defaultPermissionMode?: string }).defaultPermissionMode).toBeUndefined()
  })

  it('preserves local MCP keys when importing', () => {
    // Set local MCP keys
    updateGlobalSettings({ notionMcpKey: 'local-notion', sentryMcpKey: 'local-sentry' })
    const incoming: Settings = {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: makeGlobalSettings({
        dangerouslySkipPermissions: true,
        prPromptTemplate: 'imported',
        gitConventions: 'imported',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        notionMcpKey: '', // stripped on export
        sentryMcpKey: '', // stripped on export
        tags: ['imported-tag'],
        worktreesPath: '$HOME/kobo/worktress',
      }),
      projects: [],
    }
    importConfigBundle({ bundleVersion: 1, exportedAt: '', settings: incoming, templates: [] })
    const after = getGlobalSettings()
    expect(after.notionMcpKey).toBe('local-notion')
    expect(after.sentryMcpKey).toBe('local-sentry')
    expect(after.prPromptTemplate).toBe('imported')
    expect(after.tags).toEqual(['imported-tag'])
    expect(after.worktreesPath).toBe('$HOME/kobo/worktress')
  })

  it.each(['manual', 'automatic', 'hybrid'] as const)('preserves imported memory mode %s', (memoryMode) => {
    const incoming: Settings = {
      ...getSettings(),
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: makeGlobalSettings({ memoryMode }),
      projects: [],
    }
    importConfigBundle({ bundleVersion: 1, exportedAt: '', settings: incoming, templates: [] })
    expect(getGlobalSettings().memoryMode).toBe(memoryMode)
  })

  it('rejects an invalid imported memory mode before replacing settings', () => {
    const before = getSettings()
    const incoming = structuredClone(before)
    ;(incoming.global as unknown as Record<string, unknown>).memoryMode = 'invalid'
    expect(() => importConfigBundle({ bundleVersion: 1, exportedAt: '', settings: incoming, templates: [] })).toThrow(
      /memoryMode/,
    )
    expect(getSettings()).toEqual(before)
  })

  it('preserves local networkAccessToken when importing', () => {
    // networkAccessToken is not in the update allowlist — write directly to simulate a stored token
    const localSettings = getSettings()
    localSettings.global.networkAccessToken = 'local-lan-token'
    fs.writeFileSync(settingsPath, JSON.stringify(localSettings, null, 2), 'utf-8')
    const incoming: Settings = {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: makeGlobalSettings({
        dangerouslySkipPermissions: false,
        prPromptTemplate: 'imported',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: false,
        audioNotifications: false,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        notionMcpKey: '',
        sentryMcpKey: '',
        networkAccessToken: '', // stripped on export
        tags: [],
        worktreesPath: '$HOME/kobo/worktrees',
      }),
      projects: [],
    }
    importConfigBundle({ bundleVersion: 1, exportedAt: '', settings: incoming, templates: [] })
    const after = getGlobalSettings()
    expect(after.networkAccessToken).toBe('local-lan-token')
    expect(after.prPromptTemplate).toBe('imported')
  })
})

describe('worktreesPrefixByProject migration', () => {
  it('seeds false on a fresh install via defaultSettings', () => {
    // settingsPath points to a non-existent file in a fresh tmpDir (via beforeEach).
    // getSettings() creates defaults → worktreesPrefixByProject must be present.
    const settings = getGlobalSettings()
    expect(settings.worktreesPrefixByProject).toBe(false)
  })

  it('migration 14 fills missing field on upgraded installs', () => {
    // Simulate a v13 settings file that is missing the new field.
    const v13Settings = {
      schemaVersion: 13,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        // intentionally missing: worktreesPrefixByProject
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v13Settings, null, 2), 'utf-8')
    // getSettings() triggers migrations on read
    const settings = getGlobalSettings()
    expect(settings.worktreesPrefixByProject).toBe(false)
  })

  it('preserves an explicit false on upgrade — explicit choice is sticky', () => {
    // A user who deliberately turned the toggle off must not have it flipped
    // back on by a migration re-run. The guard `typeof === 'boolean'` keeps
    // the existing value untouched.
    const v13Settings = {
      schemaVersion: 13,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: false,
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v13Settings, null, 2), 'utf-8')
    const settings = getGlobalSettings()
    expect(settings.worktreesPrefixByProject).toBe(false)
  })
})

describe('reviewPromptTemplate (migration v15)', () => {
  it('seeds a non-empty default on a fresh install via defaultSettings', () => {
    const global = getGlobalSettings()
    expect(typeof global.reviewPromptTemplate).toBe('string')
    expect(global.reviewPromptTemplate.length).toBeGreaterThan(0)
  })

  it('migration v15 fills missing global field on upgraded installs', () => {
    const v14Settings = {
      schemaVersion: 14,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: true,
        // intentionally missing: reviewPromptTemplate
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v14Settings, null, 2), 'utf-8')
    const settings = getGlobalSettings()
    expect(typeof settings.reviewPromptTemplate).toBe('string')
    expect(settings.reviewPromptTemplate.length).toBeGreaterThan(0)
  })

  it('migration v15 backfills reviewPromptTemplate as empty string on existing projects', () => {
    const v14Settings = {
      schemaVersion: 14,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: true,
      },
      projects: [
        {
          path: '/legacy-project',
          displayName: 'legacy',
          defaultSourceBranch: '',
          defaultModel: '',
          dangerouslySkipPermissions: true,
          prPromptTemplate: '',
          gitConventions: '',
          setupScript: '',
          devServer: { startCommand: '', stopCommand: '' },
          e2e: { framework: '', skill: '', prompt: '' },
          finalization: { prompt: 'do quality checks' },
          // intentionally missing: reviewPromptTemplate
        },
      ],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v14Settings, null, 2), 'utf-8')
    getGlobalSettings() // triggers migration
    const project = getProjectSettings('/legacy-project')
    expect(project?.reviewPromptTemplate).toBe('')
  })

  it('schemaVersion bumps to 15 (or higher) after running migrations on legacy data', () => {
    const v14Settings = {
      schemaVersion: 14,
      global: {},
      projects: [],
    }
    const migrated = runSettingsMigrations(v14Settings as unknown as Record<string, unknown>)
    expect(migrated.schemaVersion).toBeGreaterThanOrEqual(15)
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })

  it('preserves an existing custom global reviewPromptTemplate on re-migration', () => {
    const customSettings = {
      schemaVersion: 14,
      global: {
        reviewPromptTemplate: 'my custom review template',
      },
      projects: [],
    }
    const migrated = runSettingsMigrations(customSettings as unknown as Record<string, unknown>)
    expect(migrated.global.reviewPromptTemplate).toBe('my custom review template')
  })

  it('getEffectiveSettings returns the project reviewPromptTemplate when non-empty', () => {
    getSettings()
    upsertProject('/tmp/proj-review-1', {
      reviewPromptTemplate: 'project-review-template',
    })
    const effective = getEffectiveSettings('/tmp/proj-review-1')
    expect(effective.reviewPromptTemplate).toBe('project-review-template')
  })

  it('getEffectiveSettings falls back to global reviewPromptTemplate when project field is empty', () => {
    getSettings()
    updateGlobalSettings({ reviewPromptTemplate: 'global-review-template' })
    upsertProject('/tmp/proj-review-2', { reviewPromptTemplate: '' })
    const effective = getEffectiveSettings('/tmp/proj-review-2')
    expect(effective.reviewPromptTemplate).toBe('global-review-template')
  })

  it('getEffectiveSettings returns global reviewPromptTemplate when no project exists', () => {
    getSettings()
    updateGlobalSettings({ reviewPromptTemplate: 'global-only' })
    const effective = getEffectiveSettings('/non/existent/proj-review')
    expect(effective.reviewPromptTemplate).toBe('global-only')
  })

  it('persists reviewPromptTemplate via updateGlobalSettings', () => {
    getSettings()
    updateGlobalSettings({ reviewPromptTemplate: 'updated' })
    const reloaded = getGlobalSettings()
    expect(reloaded.reviewPromptTemplate).toBe('updated')
  })

  it('persists reviewPromptTemplate via upsertProject', () => {
    getSettings()
    upsertProject('/tmp/proj-review-3', { reviewPromptTemplate: 'project rules' })
    const project = getProjectSettings('/tmp/proj-review-3')
    expect(project?.reviewPromptTemplate).toBe('project rules')
  })
})

describe('initial-prompt defaults', () => {
  it('global defaults expose notionInitialPromptTemplate and sentryInitialPromptTemplate non-empty', () => {
    const g = getGlobalSettings()
    expect(typeof g.notionInitialPromptTemplate).toBe('string')
    expect(g.notionInitialPromptTemplate.length).toBeGreaterThan(0)
    expect(typeof g.sentryInitialPromptTemplate).toBe('string')
    expect(g.sentryInitialPromptTemplate.length).toBeGreaterThan(0)
  })

  it('project defaults expose both keys as empty strings', () => {
    getSettings()
    upsertProject('/some/path', {})
    const p = getProjectSettings('/some/path')
    expect(p?.notionInitialPromptTemplate).toBe('')
    expect(p?.sentryInitialPromptTemplate).toBe('')
  })
})

describe('settings migration v16 — add Notion/Sentry initial prompts', () => {
  it('seeds the two global defaults when missing on a v15 settings file', () => {
    const v15Settings = {
      schemaVersion: 15,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        reviewPromptTemplate: 'existing review template',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: true,
        // intentionally missing: notionInitialPromptTemplate, sentryInitialPromptTemplate
      },
      projects: [
        {
          path: '/p',
          displayName: '',
          defaultSourceBranch: '',
          defaultModel: '',
          dangerouslySkipPermissions: true,
          prPromptTemplate: '',
          reviewPromptTemplate: '',
          gitConventions: '',
          setupScript: '',
          devServer: { startCommand: '', stopCommand: '' },
          e2e: { framework: '', skill: '', prompt: '' },
          finalization: { prompt: '' },
        },
      ],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v15Settings, null, 2), 'utf-8')
    const loaded = getGlobalSettings()
    expect(typeof loaded.notionInitialPromptTemplate).toBe('string')
    expect(loaded.notionInitialPromptTemplate.length).toBeGreaterThan(0)
    expect(typeof loaded.sentryInitialPromptTemplate).toBe('string')
    expect(loaded.sentryInitialPromptTemplate.length).toBeGreaterThan(0)
  })

  it('seeds an empty string on each project entry when the field is missing', () => {
    const v15Settings = {
      schemaVersion: 15,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        reviewPromptTemplate: '',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: true,
      },
      projects: [
        {
          path: '/p',
          displayName: '',
          defaultSourceBranch: '',
          defaultModel: '',
          dangerouslySkipPermissions: true,
          prPromptTemplate: '',
          reviewPromptTemplate: '',
          gitConventions: '',
          setupScript: '',
          devServer: { startCommand: '', stopCommand: '' },
          e2e: { framework: '', skill: '', prompt: '' },
          finalization: { prompt: '' },
          // intentionally missing: notionInitialPromptTemplate, sentryInitialPromptTemplate
        },
      ],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v15Settings, null, 2), 'utf-8')
    getGlobalSettings() // triggers migration
    const proj = getProjectSettings('/p')
    expect(proj?.notionInitialPromptTemplate).toBe('')
    expect(proj?.sentryInitialPromptTemplate).toBe('')
  })

  it('does not overwrite an already-set value on either field', () => {
    const v15Settings = {
      schemaVersion: 15,
      global: {
        defaultModel: 'claude-opus-4-7',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        reviewPromptTemplate: '',
        notionInitialPromptTemplate: 'CUSTOM',
        sentryInitialPromptTemplate: 'CUSTOM-SENTRY',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: true,
      },
      projects: [
        {
          path: '/p',
          displayName: '',
          defaultSourceBranch: '',
          defaultModel: '',
          dangerouslySkipPermissions: true,
          prPromptTemplate: '',
          reviewPromptTemplate: '',
          notionInitialPromptTemplate: 'CUSTOM-PROJ-NOTION',
          sentryInitialPromptTemplate: 'CUSTOM-PROJ',
          gitConventions: '',
          setupScript: '',
          devServer: { startCommand: '', stopCommand: '' },
          e2e: { framework: '', skill: '', prompt: '' },
          finalization: { prompt: '' },
        },
      ],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(v15Settings, null, 2), 'utf-8')
    const g = getGlobalSettings()
    expect(g.notionInitialPromptTemplate).toBe('CUSTOM')
    expect(g.sentryInitialPromptTemplate).toBe('CUSTOM-SENTRY')
    const p = getProjectSettings('/p')
    expect(p?.notionInitialPromptTemplate).toBe('CUSTOM-PROJ-NOTION')
    expect(p?.sentryInitialPromptTemplate).toBe('CUSTOM-PROJ')
  })
})

describe('settings migration v19 — split defaultModel by engine', () => {
  it('migrates legacy defaultModel to defaultModelByEngine.claude-code', () => {
    const legacy = {
      schemaVersion: 18,
      global: {
        defaultModel: 'claude-sonnet-4-6',
        dangerouslySkipPermissions: true,
        prPromptTemplate: '',
        reviewPromptTemplate: '',
        gitConventions: '',
        editorCommand: '',
        browserNotifications: true,
        audioNotifications: true,
        audioNotificationSound: 'neutral.wav',
        audioNotificationVolume: 1,
        notionStatusProperty: '',
        notionInProgressStatus: '',
        defaultPermissionMode: 'plan',
        notionMcpKey: '',
        sentryMcpKey: '',
        tags: [],
        worktreesPath: '.worktrees',
        worktreesPrefixByProject: false,
        voiceEnabled: false,
        voicePttKey: 'alt',
        voiceLanguage: 'auto',
        voiceModel: null,
        voiceCommandPath: '',
        voiceFfmpegPath: '',
        voiceTemperature: 0,
        voicePrompt: '',
        voiceTranslateToEnglish: false,
        voiceSuppressNonSpeechTokens: true,
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy), 'utf-8')
    const settings = getSettings()
    // v19 seeds codex with `auto`; v57 then moves that seed onto the shipped default.
    expect(settings.global.defaultModelByEngine).toEqual({
      'claude-code': 'claude-sonnet-4-6',
      codex: 'gpt-5.6-terra',
      'mistral-vibe': 'auto',
    })
    // Legacy field must be deleted
    expect((settings.global as unknown as { defaultModel?: string }).defaultModel).toBeUndefined()
  })

  it('lands on the shipped default models when legacy field is empty', () => {
    const legacy = { schemaVersion: 18, global: { defaultModel: '' }, projects: [] }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultModelByEngine['claude-code']).toBe('claude-sonnet-5')
    expect(settings.global.defaultModelByEngine.codex).toBe('gpt-5.6-terra')
  })

  it('preserves an existing defaultModelByEngine and backfills missing keys', () => {
    const existing = {
      schemaVersion: 18,
      global: { defaultModelByEngine: { 'claude-code': 'claude-opus-4-7' } },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(existing), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultModelByEngine['claude-code']).toBe('claude-opus-4-7')
    expect(settings.global.defaultModelByEngine.codex).toBe('gpt-5.6-terra')
  })
})

describe('settings migration v20 — split defaultPermissionMode by engine', () => {
  it('migrates legacy defaultPermissionMode to defaultPermissionModeByEngine.claude-code', () => {
    const legacy = { schemaVersion: 19, global: { defaultPermissionMode: 'strict' }, projects: [] }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultPermissionModeByEngine).toEqual({
      'claude-code': 'strict',
      codex: 'strict',
      'mistral-vibe': 'interactive',
    })
    // Legacy field must be deleted
    expect((settings.global as unknown as { defaultPermissionMode?: string }).defaultPermissionMode).toBeUndefined()
  })

  it('preserves interactive verbatim for both engines', () => {
    const legacy = { schemaVersion: 19, global: { defaultPermissionMode: 'interactive' }, projects: [] }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultPermissionModeByEngine['claude-code']).toBe('interactive')
    expect(settings.global.defaultPermissionModeByEngine.codex).toBe('interactive')
  })

  it('defaults to plan when legacy field is missing', () => {
    const legacy = { schemaVersion: 19, global: {}, projects: [] }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultPermissionModeByEngine['claude-code']).toBe('plan')
    expect(settings.global.defaultPermissionModeByEngine.codex).toBe('plan')
  })

  it('preserves an existing defaultPermissionModeByEngine and backfills missing keys', () => {
    const existing = {
      schemaVersion: 19,
      global: { defaultPermissionModeByEngine: { 'claude-code': 'bypass' } },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(existing), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultPermissionModeByEngine['claude-code']).toBe('bypass')
    // Backfilled from legacy 'plan' since the user didn't set codex explicitly.
    expect(settings.global.defaultPermissionModeByEngine.codex).toBe('plan')
  })

  it('leaves an explicit codex=interactive in place', () => {
    const existing = {
      schemaVersion: 19,
      global: {
        defaultPermissionModeByEngine: { 'claude-code': 'interactive', codex: 'interactive' },
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(existing), 'utf-8')
    const settings = getSettings()
    expect(settings.global.defaultPermissionModeByEngine['claude-code']).toBe('interactive')
    expect(settings.global.defaultPermissionModeByEngine.codex).toBe('interactive')
  })
})

describe('migration v21 — add-project-color-and-flatten', () => {
  it('fresh project defaults include color=null', () => {
    getSettings()
    const proj = upsertProject('/tmp/p1', { displayName: 'P1' })
    expect(proj.color).toBeNull()
  })

  it('fresh global settings include flattenWorkspaceList=false', () => {
    const settings = getSettings()
    expect(settings.global.flattenWorkspaceList).toBe(false)
  })

  it('upsertProject accepts a valid palette colour', () => {
    getSettings()
    upsertProject('/tmp/p1', { displayName: 'P1' })
    const updated = upsertProject('/tmp/p1', { color: 'purple-5' })
    expect(updated.color).toBe('purple-5')
  })

  it('upsertProject ignores an invalid colour (keeps previous)', () => {
    getSettings()
    upsertProject('/tmp/p1', { color: 'purple-5' })
    const updated = upsertProject('/tmp/p1', { color: 'not-a-color' as never })
    expect(updated.color).toBe('purple-5')
  })

  it('upsertProject accepts null (clears the colour)', () => {
    getSettings()
    upsertProject('/tmp/p1', { color: 'purple-5' })
    const updated = upsertProject('/tmp/p1', { color: null })
    expect(updated.color).toBeNull()
  })
})

describe('migration v22 — add-skill-suite-selector', () => {
  it('fresh project defaults include skillSuite=standard', () => {
    const settings = getSettings()
    expect(settings.global.skillSuite).toBe('standard')
  })

  it('fresh project seeds the 4 custom* fields with agnostic defaults', () => {
    const settings = getSettings()
    expect(settings.global.customReviewTemplate).toContain('reviewing code changes')
    expect(settings.global.customAutoLoopReviewGate).toContain('Code review gate')
    expect(settings.global.customAutoLoopGroomingIntro).toContain('GROOMING session only')
    expect(settings.global.customQaPromptTemplate).toContain('QA pass for workspace')
  })

  it('existing users without skillSuite are auto-migrated to superpowers', () => {
    // Seed a legacy settings file (no skillSuite, no custom* fields) and confirm
    // the migration backfills them.
    const legacy = {
      schemaVersion: 21,
      global: {
        flattenWorkspaceList: false,
      },
      projects: [],
    }
    fs.writeFileSync(settingsPath, JSON.stringify(legacy, null, 2), 'utf-8')

    const settings = getSettings()
    expect(settings.global.skillSuite).toBe('superpowers')
    expect(typeof settings.global.customReviewTemplate).toBe('string')
    expect(settings.global.customReviewTemplate.length).toBeGreaterThan(0)
    expect(typeof settings.global.customAutoLoopReviewGate).toBe('string')
    expect(settings.global.customAutoLoopReviewGate.length).toBeGreaterThan(0)
    expect(typeof settings.global.customAutoLoopGroomingIntro).toBe('string')
    expect(settings.global.customAutoLoopGroomingIntro.length).toBeGreaterThan(0)
    expect(typeof settings.global.customQaPromptTemplate).toBe('string')
    expect(settings.global.customQaPromptTemplate.length).toBeGreaterThan(0)
  })

  it('updateGlobalSettings accepts skillSuite=gstack', () => {
    updateGlobalSettings({ skillSuite: 'gstack' })
    expect(getSettings().global.skillSuite).toBe('gstack')
  })

  it('updateGlobalSettings accepts skillSuite=custom', () => {
    updateGlobalSettings({ skillSuite: 'custom' })
    expect(getSettings().global.skillSuite).toBe('custom')
  })

  it.each(['manual', 'automatic', 'hybrid'] as const)('persists memoryMode=%s', (memoryMode) => {
    updateGlobalSettings({ memoryMode })
    expect(getGlobalSettings().memoryMode).toBe(memoryMode)
  })

  it('rejects an unknown memory mode without changing the stored mode', () => {
    updateGlobalSettings({ memoryMode: 'manual' })
    expect(() => updateGlobalSettings({ memoryMode: 'unknown' as never })).toThrow(/Invalid memoryMode/)
    expect(getGlobalSettings().memoryMode).toBe('manual')
  })

  it('updateGlobalSettings accepts skillSuite=ecc', () => {
    updateGlobalSettings({ skillSuite: 'ecc' })
    expect(getSettings().global.skillSuite).toBe('ecc')
  })

  it('updateGlobalSettings accepts skillSuite=superpowers+gstack+ecc', () => {
    updateGlobalSettings({ skillSuite: 'superpowers+gstack+ecc' })
    expect(getSettings().global.skillSuite).toBe('superpowers+gstack+ecc')
  })

  it('updateGlobalSettings rejects invalid skillSuite values (previous value preserved)', () => {
    updateGlobalSettings({ skillSuite: 'gstack' })
    updateGlobalSettings({ skillSuite: 'not-a-suite' as never })
    expect(getSettings().global.skillSuite).toBe('gstack')
  })

  it('updateGlobalSettings accepts the 4 custom* string fields', () => {
    updateGlobalSettings({
      customReviewTemplate: 'CR',
      customAutoLoopReviewGate: 'CG',
      customAutoLoopGroomingIntro: 'CI',
      customQaPromptTemplate: 'CQ',
    })
    const s = getSettings()
    expect(s.global.customReviewTemplate).toBe('CR')
    expect(s.global.customAutoLoopReviewGate).toBe('CG')
    expect(s.global.customAutoLoopGroomingIntro).toBe('CI')
    expect(s.global.customQaPromptTemplate).toBe('CQ')
  })
})

describe('forge project setting', () => {
  it('migration v32 backfills forge="auto" on existing projects', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 31,
      global: {},
      projects: [{ path: '/p1' }],
    })
    expect((migrated.projects[0] as { forge?: string }).forge).toBe('auto')
  })

  it('migration v32 leaves an explicit forge value untouched', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 31,
      global: {},
      projects: [{ path: '/p1', forge: 'gitlab' }],
    })
    expect((migrated.projects[0] as { forge?: string }).forge).toBe('gitlab')
  })
})

describe('changeSourceBranchScript setting', () => {
  it('migration v33 seeds global with the Kōbō default script and leaves projects empty (inherit)', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 32,
      global: {},
      projects: [{ path: '/p1' }, { path: '/p2', changeSourceBranchScript: 'echo custom' }],
    })
    // Match a stable marker rather than the full bash body.
    const seededGlobal = (migrated.global as unknown as Record<string, unknown>).changeSourceBranchScript as string
    expect(typeof seededGlobal).toBe('string')
    expect(seededGlobal.length).toBeGreaterThan(0)
    expect(seededGlobal).toContain('Kōbō default change-source-branch script')
    expect((migrated.projects[0] as unknown as Record<string, unknown>).changeSourceBranchScript).toBe('')
    expect((migrated.projects[1] as unknown as Record<string, unknown>).changeSourceBranchScript).toBe('echo custom')
  })

  it('getEffectiveSettings cascades project override over global default', () => {
    // Per-test isolated settings path (mirrors existing tests in this file)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-settings-csbs-'))
    _setSettingsPath(path.join(tmp, 'settings.json'))
    try {
      updateGlobalSettings({ changeSourceBranchScript: 'global.sh' } as Partial<GlobalSettings>)
      upsertProject('/p1', { changeSourceBranchScript: 'project.sh' } as Partial<ProjectSettings>)
      expect(getEffectiveSettings('/p1').changeSourceBranchScript).toBe('project.sh')
      // Empty project override falls back to global
      upsertProject('/p2', { changeSourceBranchScript: '' } as Partial<ProjectSettings>)
      expect(getEffectiveSettings('/p2').changeSourceBranchScript).toBe('global.sh')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('migration v34 seeds global ciFixPromptTemplate and leaves projects empty (inherit)', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 33,
      global: {},
      projects: [{ path: '/p1' }, { path: '/p2', ciFixPromptTemplate: 'custom fix prompt' }],
    })
    const seededGlobal = (migrated.global as unknown as Record<string, unknown>).ciFixPromptTemplate as string
    expect(typeof seededGlobal).toBe('string')
    expect(seededGlobal.length).toBeGreaterThan(0)
    expect(seededGlobal).toContain('{{pr_url}}')
    expect(seededGlobal).toContain('{{failed_jobs}}')
    expect((migrated.projects[0] as unknown as Record<string, unknown>).ciFixPromptTemplate).toBe('')
    expect((migrated.projects[1] as unknown as Record<string, unknown>).ciFixPromptTemplate).toBe('custom fix prompt')
  })

  it('getEffectiveSettings cascades project ciFixPromptTemplate over global default', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-settings-cifix-'))
    _setSettingsPath(path.join(tmp, 'settings.json'))
    try {
      updateGlobalSettings({ ciFixPromptTemplate: 'global ci fix' } as Partial<GlobalSettings>)
      upsertProject('/p1', { ciFixPromptTemplate: 'project ci fix' } as Partial<ProjectSettings>)
      expect(getEffectiveSettings('/p1').ciFixPromptTemplate).toBe('project ci fix')
      upsertProject('/p2', { ciFixPromptTemplate: '' } as Partial<ProjectSettings>)
      expect(getEffectiveSettings('/p2').ciFixPromptTemplate).toBe('global ci fix')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('terminalCommand setting (migration v37)', () => {
  it('migration v37 seeds terminalCommand to empty string when absent', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 36,
      global: {},
      projects: [],
    })
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect((migrated.global as unknown as Record<string, unknown>).terminalCommand).toBe('')
  })

  it('migration v37 preserves an existing terminalCommand value', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 36,
      global: { terminalCommand: 'xterm' },
      projects: [],
    })
    expect((migrated.global as unknown as Record<string, unknown>).terminalCommand).toBe('xterm')
  })
})

describe('network access settings (v39)', () => {
  it('fresh install has network access disabled with empty token', () => {
    const global = getGlobalSettings()
    expect(global.networkAccessEnabled).toBe(false)
    expect(global.networkAccessToken).toBe('')
  })

  it('SETTINGS_SCHEMA_VERSION is at least 39', () => {
    expect(SETTINGS_SCHEMA_VERSION).toBeGreaterThanOrEqual(39)
  })

  it('upgrades a v38 settings file without losing data and adds network fields', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 38,
        global: { terminalCommand: 'xterm', finalizationPrompt: 'keep me' },
        projects: [],
      }),
    )
    getSettings()
    const global = getGlobalSettings()
    expect(global.terminalCommand).toBe('xterm')
    expect(global.finalizationPrompt).toBe('keep me')
    expect(global.networkAccessEnabled).toBe(false)
    expect(global.networkAccessToken).toBe('')
  })
})

describe('network access behind-proxy setting (v41)', () => {
  it('fresh install has behindProxy disabled', () => {
    const global = getGlobalSettings()
    expect(global.networkAccessBehindProxy).toBe(false)
  })

  it('SETTINGS_SCHEMA_VERSION is at least 41', () => {
    expect(SETTINGS_SCHEMA_VERSION).toBeGreaterThanOrEqual(41)
  })

  it('upgrades a v40 settings file without losing data and adds networkAccessBehindProxy', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 40,
        global: { networkAccessEnabled: true, networkAccessToken: 'keep-me' },
        projects: [],
      }),
    )
    getSettings()
    const global = getGlobalSettings()
    expect(global.networkAccessEnabled).toBe(true)
    expect(global.networkAccessToken).toBe('keep-me')
    expect(global.networkAccessBehindProxy).toBe(false)
  })
})

describe('question notification sound (v40)', () => {
  it('fresh install defaults the question sound to the general sound', () => {
    expect(getGlobalSettings().audioQuestionSound).toBe('inherit')
  })

  it('SETTINGS_SCHEMA_VERSION is at least 40', () => {
    expect(SETTINGS_SCHEMA_VERSION).toBeGreaterThanOrEqual(40)
  })

  it('upgrades a v39 settings file without losing data and seeds the question sound', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 39,
        global: { audioNotificationSound: 'ready.wav', networkAccessToken: 'keep-me' },
        projects: [],
      }),
    )
    getSettings()
    const global = getGlobalSettings()
    expect(global.audioNotificationSound).toBe('ready.wav') // preserved
    expect(global.networkAccessToken).toBe('keep-me') // preserved
    expect(global.audioQuestionSound).toBe('neutral.wav') // seeded
  })

  it('updateGlobalSettings can change the question sound (it is in the allowlist)', () => {
    updateGlobalSettings({ audioQuestionSound: 'ready.wav' })
    expect(getGlobalSettings().audioQuestionSound).toBe('ready.wav')
  })
})

describe('workspace-created notification settings', () => {
  it('seeds a dedicated workspace-created sound and keeps the legacy volume', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 41,
        global: { audioNotificationVolume: 0.35 },
        projects: [],
      }),
    )

    const global = getGlobalSettings()

    expect(global.audioWorkspaceCreatedSound).toBe('neutral.wav')
    expect(global.audioQuestionVolume).toBe(0.35)
    expect(global.audioWorkspaceCreatedVolume).toBe(0.35)
    expect(global.audioQuestionNotifications).toBe(true)
    expect(global.audioWorkspaceCreatedNotifications).toBe(true)
  })

  it('allows updating the dedicated sounds and volumes', () => {
    updateGlobalSettings({
      audioWorkspaceCreatedSound: 'neutral.wav',
      audioQuestionVolume: 0.4,
      audioWorkspaceCreatedVolume: 0.65,
    })

    const global = getGlobalSettings()
    expect(global.audioWorkspaceCreatedSound).toBe('neutral.wav')
    expect(global.audioQuestionVolume).toBe(0.4)
    expect(global.audioWorkspaceCreatedVolume).toBe(0.65)
  })
})

const PR_SOUND_DEFAULTS = {
  audioPrCiFailedSound: 'inherit',
  audioPrCiFailedEnabled: false,
  audioPrCiFailedVolume: 1,
  audioPrCiRecoveredSound: 'inherit',
  audioPrCiRecoveredEnabled: false,
  audioPrCiRecoveredVolume: 1,
  audioPrChangesRequestedSound: 'inherit',
  audioPrChangesRequestedEnabled: false,
  audioPrChangesRequestedVolume: 1,
  audioPrApprovedSound: 'inherit',
  audioPrApprovedEnabled: false,
  audioPrApprovedVolume: 1,
  audioPrMergeConflictSound: 'inherit',
  audioPrMergeConflictEnabled: false,
  audioPrMergeConflictVolume: 1,
  audioPrReadyToMergeSound: 'inherit',
  audioPrReadyToMergeEnabled: false,
  audioPrReadyToMergeVolume: 1,
  audioPrMergedSound: 'inherit',
  audioPrMergedEnabled: false,
  audioPrMergedVolume: 1,
} as const

describe('PR notification sounds (v45)', () => {
  it('fresh installs inherit the general sound for every PR event', () => {
    expect(getGlobalSettings()).toMatchObject(PR_SOUND_DEFAULTS)
    expect(getGlobalSettings()).toMatchObject({
      audioNotifications: false,
      audioQuestionNotifications: false,
      audioWorkspaceCreatedNotifications: false,
    })
  })

  it('upgrades v43 without losing existing notification settings', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 43,
        global: {
          audioNotificationSound: 'ready.wav',
          audioQuestionSound: 'neutral.wav',
          networkAccessToken: 'keep-me',
        },
        projects: [],
      }),
    )

    getSettings()

    expect(getGlobalSettings()).toMatchObject({
      ...PR_SOUND_DEFAULTS,
      // v45 is historical and remains unchanged for existing users upgrading
      // from a v43 settings file; only fresh-install defaults are muted.
      audioPrCiFailedEnabled: true,
      audioPrCiRecoveredEnabled: true,
      audioPrChangesRequestedEnabled: true,
      audioPrApprovedEnabled: true,
      audioPrMergeConflictEnabled: true,
      audioPrReadyToMergeEnabled: true,
      audioPrMergedEnabled: true,
      audioNotificationSound: 'ready.wav',
      audioQuestionSound: 'neutral.wav',
      networkAccessToken: 'keep-me',
    })
    expect(getSettings().schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })

  it('adds the auto-loop retry limit while preserving existing settings', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 48,
        global: { audioAgentErrorNotifications: true },
        projects: [],
      }),
    )

    expect(getGlobalSettings()).toMatchObject({
      audioAgentErrorNotifications: true,
      autoLoopMaxRetries: 5,
    })
  })

  it('preserves existing valid values instead of overwriting them', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 43,
        global: {
          audioPrCiFailedSound: 'ready.wav',
          audioPrMergedSound: 'none',
        },
        projects: [],
      }),
    )

    getSettings()

    expect(getGlobalSettings().audioPrCiFailedSound).toBe('ready.wav')
    expect(getGlobalSettings().audioPrMergedSound).toBe('inherit')
    expect(getGlobalSettings().audioPrMergedEnabled).toBe(false)
  })

  it('migrates legacy no-sound selections to disabled cards and preserves effective volume', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 44,
        global: {
          audioNotificationVolume: 0.35,
          audioPrCiFailedSound: 'none',
          audioPrApprovedSound: 'neutral.wav',
        },
        projects: [],
      }),
    )

    const global = getGlobalSettings()

    expect(global).toMatchObject({
      audioPrCiFailedSound: 'inherit',
      audioPrCiFailedEnabled: false,
      audioPrCiFailedVolume: 0.35,
      audioPrApprovedSound: 'neutral.wav',
      audioPrApprovedEnabled: true,
      audioPrApprovedVolume: 0.35,
    })
  })

  it('allows all seven fields through updateGlobalSettings', () => {
    updateGlobalSettings({
      audioPrCiFailedSound: 'ready.wav',
      audioPrCiRecoveredSound: 'ready.wav',
      audioPrChangesRequestedSound: 'none',
      audioPrApprovedSound: 'neutral.wav',
      audioPrMergeConflictSound: 'ready.wav',
      audioPrReadyToMergeSound: 'ready.wav',
      audioPrMergedSound: 'ready.wav',
    })

    expect(getGlobalSettings()).toMatchObject({
      audioPrCiFailedSound: 'ready.wav',
      audioPrCiRecoveredSound: 'ready.wav',
      audioPrChangesRequestedSound: 'none',
      audioPrApprovedSound: 'neutral.wav',
      audioPrMergeConflictSound: 'ready.wav',
      audioPrReadyToMergeSound: 'ready.wav',
      audioPrMergedSound: 'ready.wav',
    })
  })

  it('allows and clamps the per-event audio controls', () => {
    updateGlobalSettings({
      audioPrCiFailedEnabled: false,
      audioPrCiFailedVolume: 2,
      audioPrApprovedEnabled: true,
      audioPrApprovedVolume: 0.35,
      audioPrMergedVolume: Number.NaN,
    })

    expect(getGlobalSettings()).toMatchObject({
      audioPrCiFailedEnabled: false,
      audioPrCiFailedVolume: 1,
      audioPrApprovedEnabled: true,
      audioPrApprovedVolume: 0.35,
      audioPrMergedVolume: 1,
    })
  })
})

describe('whip feature toggle (v51)', () => {
  it('defaults fresh installations to disabled', () => {
    expect(getGlobalSettings().whipEnabled).toBe(false)
  })

  it('migrates existing settings to disabled without losing other values', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 50,
      global: { audioNotifications: true },
      projects: [],
    })

    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.whipEnabled).toBe(false)
    expect(migrated.global.audioNotifications).toBe(true)
  })

  it('preserves and persists an enabled preference', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 50,
      global: { whipEnabled: true },
      projects: [],
    })
    expect(migrated.global.whipEnabled).toBe(true)

    const updated = updateGlobalSettings({ whipEnabled: true })
    expect(updated.whipEnabled).toBe(true)
    expect(getGlobalSettings().whipEnabled).toBe(true)
  })

  it.each(['false', null, 1])('normalizes invalid v51 values to disabled: %j', (whipEnabled) => {
    const migrated = runSettingsMigrations({
      schemaVersion: 51,
      global: { whipEnabled },
      projects: [],
    })

    expect(migrated.global.whipEnabled).toBe(false)
  })

  it.each(['false', null, 1])('normalizes invalid updates to disabled: %j', (whipEnabled) => {
    updateGlobalSettings({ whipEnabled: true })

    const updated = updateGlobalSettings({ whipEnabled } as unknown as Partial<GlobalSettings>)

    expect(updated.whipEnabled).toBe(false)
    expect(getGlobalSettings().whipEnabled).toBe(false)
  })

  it('defaults fresh installations to the portable whip shortcut', () => {
    expect(getGlobalSettings().whipShortcut).toBe('mod+shift+x')
  })

  it('migrates v51 settings to the default shortcut without losing values', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 51,
      global: { whipEnabled: true, editorCommand: 'zed' },
      projects: [],
    })

    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.whipShortcut).toBe('mod+shift+x')
    expect(migrated.global.editorCommand).toBe('zed')
  })

  it.each([
    '',
    'mod',
    'control',
    'mod+control',
    'ctrl',
    'mod+ctrl',
    'meta',
    'alt',
    'shift',
    'mod+w',
    'mod+shift+w',
    'ctrl+w',
    'ctrl+shift+w',
    'meta+w',
    'meta+shift+w',
    'mod++x',
    42,
    null,
  ])('normalizes an invalid shortcut to the default: %j', (whipShortcut) => {
    const migrated = runSettingsMigrations({
      schemaVersion: 52,
      global: { whipShortcut },
      projects: [],
    })

    expect(migrated.global.whipShortcut).toBe('mod+shift+x')
  })

  it.each(['control', 'mod+control', 'ctrl', 'mod+ctrl', 'meta', 'alt', 'shift', 'mod'])(
    'normalizes a modifier-only shortcut update to the default: %s',
    (whipShortcut) => {
      const updated = updateGlobalSettings({ whipShortcut } as Partial<GlobalSettings>)

      expect(updated.whipShortcut).toBe('mod+shift+x')
      expect(getGlobalSettings().whipShortcut).toBe('mod+shift+x')
    },
  )

  it('persists a valid custom shortcut', () => {
    const updated = updateGlobalSettings({ whipShortcut: 'alt+k' } as Partial<GlobalSettings>)

    expect(updated.whipShortcut).toBe('alt+k')
    expect(getGlobalSettings().whipShortcut).toBe('alt+k')
  })

  it('defaults fresh installations to full whip volume', () => {
    expect(getGlobalSettings().whipVolume).toBe(1)
  })

  it('migrates v52 settings to full whip volume without losing values', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 52,
      global: { whipEnabled: true, whipShortcut: 'alt+k', editorCommand: 'zed' },
      projects: [],
    })

    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
    expect(migrated.global.whipVolume).toBe(1)
    expect(migrated.global.whipShortcut).toBe('alt+k')
    expect(migrated.global.editorCommand).toBe('zed')
  })

  it('persists normalized whip values from a malformed current-schema file', () => {
    const current = getSettings()
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        ...current,
        global: {
          ...current.global,
          whipEnabled: 'true',
          whipShortcut: 'mod+w',
          whipVolume: 2,
          futureGlobalSetting: 'preserved',
        },
        projects: [{ path: '/future/project', futureProjectSetting: true }],
      }),
    )

    const loaded = getSettings()
    expect(loaded.global).toMatchObject({
      whipEnabled: false,
      whipShortcut: 'mod+shift+x',
      whipVolume: 1,
      futureGlobalSetting: 'preserved',
    })

    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    expect(persisted.global).toMatchObject({
      whipEnabled: false,
      whipShortcut: 'mod+shift+x',
      whipVolume: 1,
      futureGlobalSetting: 'preserved',
    })
    expect(persisted.projects).toMatchObject([{ path: '/future/project', futureProjectSetting: true }])

    const repairedTimestamp = new Date('2000-01-01T00:00:00.000Z')
    fs.utimesSync(settingsPath, repairedTimestamp, repairedTimestamp)
    const mtimeBeforeSecondRead = fs.statSync(settingsPath).mtimeMs

    const loadedAgain = getSettings()

    expect(loadedAgain.global).toMatchObject({
      whipEnabled: false,
      whipShortcut: 'mod+shift+x',
      whipVolume: 1,
      futureGlobalSetting: 'preserved',
    })
    expect(loadedAgain.projects).toMatchObject([{ path: '/future/project', futureProjectSetting: true }])
    expect(fs.statSync(settingsPath).mtimeMs).toBe(mtimeBeforeSecondRead)
  })

  it.each([null, Number.NaN, -0.1, 1.1])('normalizes malformed persisted whip volume to full: %j', (whipVolume) => {
    const migrated = runSettingsMigrations({
      schemaVersion: 53,
      global: { whipVolume },
      projects: [],
    })

    expect(migrated.global.whipVolume).toBe(1)
  })

  it.each([
    [0.35, 0.35],
    [-1, 0],
    [2, 1],
    ['0.4', 0.4],
    [Number.NaN, 1],
    [null, 1],
    [false, 1],
    ['', 1],
    ['   ', 1],
    [[], 1],
  ])('normalizes submitted whip volume %j to %j', (whipVolume, expected) => {
    const updated = updateGlobalSettings({ whipVolume } as unknown as Partial<GlobalSettings>)

    expect(updated.whipVolume).toBe(expected)
    expect(getGlobalSettings().whipVolume).toBe(expected)
  })
})

describe('updateNetworkAccessSettings()', () => {
  it('persists the token to disk (real write path, not mocked)', () => {
    updateNetworkAccessSettings({ networkAccessEnabled: true, networkAccessToken: 'test-token' })
    // Re-read from disk to prove the write actually landed — this is the path the
    // generic updateGlobalSettings allowlist silently dropped.
    const global = getGlobalSettings()
    expect(global.networkAccessEnabled).toBe(true)
    expect(global.networkAccessToken).toBe('test-token')
  })

  it('updates only the provided fields', () => {
    updateNetworkAccessSettings({ networkAccessEnabled: true, networkAccessToken: 'first' })
    updateNetworkAccessSettings({ networkAccessToken: 'rotated' })
    const global = getGlobalSettings()
    expect(global.networkAccessEnabled).toBe(true) // unchanged
    expect(global.networkAccessToken).toBe('rotated')
  })

  it('updateGlobalSettings cannot flip networkAccessEnabled (kept out of the allowlist)', () => {
    updateGlobalSettings({ networkAccessEnabled: true } as Partial<GlobalSettings>)
    // The generic update path must ignore network-access fields so PUT /global
    // cannot bind the server wide without a token.
    expect(getGlobalSettings().networkAccessEnabled).toBe(false)
  })

  it('updateGlobalSettings cannot inject a networkAccessToken', () => {
    updateGlobalSettings({ networkAccessToken: 'injected' } as Partial<GlobalSettings>)
    expect(getGlobalSettings().networkAccessToken).toBe('')
  })
})

describe('lifecycle hook scripts (v55)', () => {
  it('seeds every hook disabled on a fresh install', () => {
    expect(getGlobalSettings()).toMatchObject({
      sessionEndedScript: '',
      prMergedScript: '',
      autoLoopDisabledScript: '',
    })
  })

  it('adds the hooks to a v54 file without touching what is already there', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 54,
        global: { archiveScript: 'echo archived', networkAccessToken: 'keep-me' },
        projects: [{ path: '/p', archiveScript: 'echo project' }],
      }),
    )

    const settings = getSettings()

    expect(settings.global).toMatchObject({
      archiveScript: 'echo archived',
      networkAccessToken: 'keep-me',
      sessionEndedScript: '',
      prMergedScript: '',
      autoLoopDisabledScript: '',
    })
    expect(settings.projects[0]).toMatchObject({
      archiveScript: 'echo project',
      sessionEndedScript: '',
      prMergedScript: '',
      autoLoopDisabledScript: '',
    })
  })

  it('keeps a hook the user had already written', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 54,
      global: { sessionEndedScript: 'npm test' },
      projects: [],
    })

    expect(migrated.global.sessionEndedScript).toBe('npm test')
  })

  it('cascades a project hook over the global one, empty inheriting', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 54,
        global: { sessionEndedScript: 'global-hook', prMergedScript: 'global-merged' },
        projects: [{ path: '/p', sessionEndedScript: 'project-hook' }],
      }),
    )

    const effective = getEffectiveSettings('/p')

    expect(effective.sessionEndedScript).toBe('project-hook')
    // Empty on the project side means inherit, exactly like every other script.
    expect(effective.prMergedScript).toBe('global-merged')
  })

  it('falls back to the global hooks for a path with no project entry', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        schemaVersion: 54,
        global: { autoLoopDisabledScript: 'notify.sh' },
        projects: [],
      }),
    )

    expect(getEffectiveSettings('/unknown').autoLoopDisabledScript).toBe('notify.sh')
  })
})

describe('activity digest setting (v58)', () => {
  it('is enabled on fresh installs and migrates older settings without losing values', () => {
    expect(getGlobalSettings().activityDigestEnabled).toBe(true)
    const migrated = runSettingsMigrations({ schemaVersion: 57, global: { editorCommand: 'keep' }, projects: [] })
    expect(migrated.global).toMatchObject({ activityDigestEnabled: true, editorCommand: 'keep' })
    expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  })

  it('preserves an explicit false during migration and across settings reloads', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 57,
      global: { activityDigestEnabled: false },
      projects: [],
    })
    expect(migrated.global.activityDigestEnabled).toBe(false)
    expect(updateGlobalSettings({ activityDigestEnabled: false }).activityDigestEnabled).toBe(false)
    _setSettingsPath(settingsPath)
    expect(getGlobalSettings().activityDigestEnabled).toBe(false)
    expect(updateGlobalSettings({ activityDigestEnabled: true }).activityDigestEnabled).toBe(true)
  })

  it.each(['false', 0, null])('rejects non-boolean value %j without changing the saved choice', (value) => {
    updateGlobalSettings({ activityDigestEnabled: false })
    const updated = updateGlobalSettings({ activityDigestEnabled: value } as unknown as Partial<GlobalSettings>)
    expect(updated.activityDigestEnabled).toBe(false)
  })
})

describe('awaiting-user reminder (v56)', () => {
  it('is off by default — a reminder that nobody asked for is a notification nobody wants', () => {
    expect(getGlobalSettings().awaitingUserReminderMinutes).toBe(0)
  })

  it('adds the key to a v55 file without disturbing it', () => {
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ schemaVersion: 55, global: { networkAccessToken: 'keep-me' }, projects: [] }),
    )

    expect(getGlobalSettings()).toMatchObject({
      networkAccessToken: 'keep-me',
      awaitingUserReminderMinutes: 0,
    })
  })

  it('keeps a delay the user had already set', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 55,
      global: { awaitingUserReminderMinutes: 15 },
      projects: [],
    })

    expect(migrated.global.awaitingUserReminderMinutes).toBe(15)
  })

  it.each([-1, 0.5, 1441, 'ten', null])('rejects the invalid delay %j and keeps the stored one', (value) => {
    updateGlobalSettings({ awaitingUserReminderMinutes: 20 })

    const updated = updateGlobalSettings({
      awaitingUserReminderMinutes: value,
    } as unknown as Partial<GlobalSettings>)

    expect(updated.awaitingUserReminderMinutes).toBe(20)
  })

  it('accepts 0 as an explicit "off", not as an invalid value', () => {
    updateGlobalSettings({ awaitingUserReminderMinutes: 20 })

    expect(updateGlobalSettings({ awaitingUserReminderMinutes: 0 }).awaitingUserReminderMinutes).toBe(0)
  })
})

describe('public release settings migrations', () => {
  it('preserves existing preferences and custom prompts through two upgrades', () => {
    const before = {
      schemaVersion: 58,
      global: {
        skillSuite: 'custom',
        customReviewTemplate: 'my review',
        prPromptTemplate: 'my PR',
        defaultModelByEngine: { codex: 'my-model' },
        audioNotifications: true,
        notionEnabled: true,
        maxConcurrentAgents: 0,
        gitConventions: 'my git policy',
        eventRetentionDays: 123,
      },
      projects: [{ path: '/project', ciFixPromptTemplate: 'my CI' }],
    }
    const upgraded = runSettingsMigrations(structuredClone(before))
    expect(upgraded.global).toMatchObject(before.global)
    expect(upgraded.projects).toMatchObject(before.projects)
    expect(upgraded.global.onboardingComplete).toBe(true)
    expect(runSettingsMigrations(structuredClone(upgraded) as unknown as Record<string, unknown>)).toEqual(upgraded)
  })

  it('updates only exact shipped prompt text, including project overrides', () => {
    const upgraded = runSettingsMigrations({
      schemaVersion: 58,
      global: { ciFixPromptTemplate: LEGACY_CI_FIX_PROMPT_TEMPLATE },
      projects: [
        { ciFixPromptTemplate: LEGACY_CI_FIX_PROMPT_TEMPLATE },
        { ciFixPromptTemplate: `${LEGACY_CI_FIX_PROMPT_TEMPLATE} Custom instruction.` },
      ],
    })
    expect(upgraded.global.ciFixPromptTemplate).toContain('only when explicitly authorized')
    expect(upgraded.projects[0].ciFixPromptTemplate).toBe(upgraded.global.ciFixPromptTemplate)
    expect(upgraded.projects[1].ciFixPromptTemplate).toBe(`${LEGACY_CI_FIX_PROMPT_TEMPLATE} Custom instruction.`)
  })

  it('keeps onboarding incomplete until explicitly acknowledged', () => {
    expect(getSettings().global.onboardingComplete).toBe(false)
    updateGlobalSettings({ onboardingComplete: 'true' } as unknown as Partial<GlobalSettings>)
    expect(getSettings().global.onboardingComplete).toBe(false)
    updateGlobalSettings({ onboardingComplete: true })
    expect(getSettings().global.onboardingComplete).toBe(true)
  })
})

describe('legacy agnostic prompt upgrades', () => {
  it('updates exact shipped review prompts but preserves custom variants on repeated migrations', () => {
    const customized = `${LEGACY_AGNOSTIC_AUTO_LOOP_REVIEW_GATE} My review policy.`
    const migrated = runSettingsMigrations({
      schemaVersion: 58,
      global: { customReviewTemplate: LEGACY_AGNOSTIC_REVIEW_TEMPLATE, customAutoLoopReviewGate: customized },
      projects: [],
    })
    expect(migrated.global.customReviewTemplate).toContain('git diff --cached')
    expect(migrated.global.customAutoLoopReviewGate).toBe(customized)
    expect(runSettingsMigrations(structuredClone(migrated) as unknown as Record<string, unknown>)).toEqual(migrated)
    const migratedGate = runSettingsMigrations({
      schemaVersion: 58,
      global: { customAutoLoopReviewGate: LEGACY_AGNOSTIC_AUTO_LOOP_REVIEW_GATE },
      projects: [],
    })
    expect(migratedGate.global.customAutoLoopReviewGate).toContain('uncommitted')
  })
})

describe('workflow settings inheritance', () => {
  it('defaults new installs to manual and preserves existing preferences on migration twice', () => {
    expect(getGlobalSettings().workflowPolicy).toEqual({ commit: 'manual', push: 'manual', publish: 'manual' })
    const old = runSettingsMigrations({ schemaVersion: 61, global: { gitConventions: 'No commits' }, projects: [] })
    expect(old.global.workflowPolicy).toEqual({ commit: 'automatic', push: 'automatic', publish: 'automatic' })
    expect(old.global.gitConventions).toBe('No commits')
    expect(runSettingsMigrations(structuredClone(old) as unknown as Record<string, unknown>)).toEqual(old)
    updateGlobalSettings({ workflowPolicy: { commit: 'automatic', push: 'manual', publish: 'manual' } })
    upsertProject('/repo', { workflowPolicy: { push: 'automatic' } })
    expect(getProjectSettings('/repo')?.workflowPolicy).toEqual({ push: 'automatic' })
    expect(() => updateGlobalSettings({ workflowPolicy: { merge: 'automatic' } as never })).toThrow(
      'Invalid workflowPolicy',
    )
  })
})

describe('shutdown script inheritance', () => {
  it('persists the global default, project override and explicit disable', () => {
    updateGlobalSettings({ shutdownScript: 'global-stop' })
    upsertProject('/tmp/shutdown-project', { shutdownScript: '' })
    expect(getEffectiveSettings('/tmp/shutdown-project').shutdownScript).toBe('global-stop')
    upsertProject('/tmp/shutdown-project', { shutdownScript: 'project-stop' })
    _setSettingsPath(settingsPath)
    expect(getEffectiveSettings('/tmp/shutdown-project').shutdownScript).toBe('project-stop')
    upsertProject('/tmp/shutdown-project', { shutdownScript: ' ' })
    expect(getEffectiveSettings('/tmp/shutdown-project').shutdownScript).toBe(' ')
    expect(getEffectiveSettings('/tmp/unconfigured-project').shutdownScript).toBe('global-stop')
  })

  it('preserves configured hooks when migrating and rejects invalid scripts', () => {
    const migrated = runSettingsMigrations({
      schemaVersion: 65,
      global: { shutdownScript: 'global-stop', stopDevServersOnShutdown: false },
      projects: [{ path: '/tmp/project', shutdownScript: 'project-stop' }, { path: '/tmp/legacy' }],
    })
    expect(migrated.global.shutdownScript).toBe('global-stop')
    expect(migrated.global.stopDevServersOnShutdown).toBe(false)
    expect(migrated.projects.map((project) => project.shutdownScript)).toEqual(['project-stop', ''])
    updateGlobalSettings({ shutdownScript: 'global-stop' })
    updateGlobalSettings({ shutdownScript: 42 } as unknown as Partial<GlobalSettings>)
    expect(getGlobalSettings().shutdownScript).toBe('global-stop')
    expect(() => upsertProject('/tmp/project', { shutdownScript: 42 } as unknown as Partial<ProjectSettings>)).toThrow(
      'Invalid shutdownScript',
    )
  })
})

it('migrates memory limits without changing the mode and persists customized limits across reloads', () => {
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      schemaVersion: 69,
      global: { ...makeGlobalSettings(), memoryMode: 'manual' },
      projects: [],
    }),
  )
  expect(getGlobalSettings()).toMatchObject({ memoryMode: 'manual', memoryLimits: DEFAULT_MEMORY_LIMITS })
  updateGlobalSettings({ memoryLimits: { ...DEFAULT_MEMORY_LIMITS, conversationTokens: 9000 } })
  _setSettingsPath(settingsPath)
  expect(getGlobalSettings().memoryLimits?.conversationTokens).toBe(9000)
})

it('defaults automatic Plan exit to false and persists only explicit boolean changes', () => {
  expect(getGlobalSettings().autoExitPlanMode).toBe(false)
  updateGlobalSettings({ autoExitPlanMode: true })
  expect(getGlobalSettings().autoExitPlanMode).toBe(true)
  updateGlobalSettings({ autoExitPlanMode: 'false' } as unknown as Partial<GlobalSettings>)
  expect(getGlobalSettings().autoExitPlanMode).toBe(true)
  updateGlobalSettings({ autoExitPlanMode: false })
  expect(getGlobalSettings().autoExitPlanMode).toBe(false)
})

it.each([undefined, false, true, 'true', 1])('migrates automatic Plan exit conservatively (%s)', (value) => {
  const migrated = runSettingsMigrations({
    schemaVersion: 70,
    global: { autoExitPlanMode: value, editorCommand: 'keep' },
    projects: [],
  })
  expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  expect(migrated.global.autoExitPlanMode).toBe(value === true)
  expect(migrated.global.editorCommand).toBe('keep')
})

describe('audit remediation 2026-11', () => {
  it.each([
    { networkAccessEnabled: true, networkAccessBehindProxy: true },
    { networkAccessEnabled: false, networkAccessBehindProxy: false },
  ])('keeps the local network policy %j when a bundle carries the opposite flags', (local) => {
    updateNetworkAccessSettings({ ...local, networkAccessToken: 'local-token' })
    const bundle = exportConfigBundle([])
    bundle.settings.global.networkAccessEnabled = !local.networkAccessEnabled
    bundle.settings.global.networkAccessBehindProxy = !local.networkAccessBehindProxy
    bundle.settings.global.editorCommand = 'imported-editor'

    importConfigBundle(bundle)

    expect(getGlobalSettings()).toMatchObject({ ...local, networkAccessToken: 'local-token' })
    expect(getGlobalSettings().editorCommand).toBe('imported-editor')
  })

  it.each([
    ['unparsable JSON', '{"global": '],
    ['a non-object document', '42'],
  ])('logs the cause and the backup path when settings.json holds %s', (_label, corrupt) => {
    fs.writeFileSync(settingsPath, corrupt)
    _setSettingsPath(settingsPath)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(getGlobalSettings()).toMatchObject({ networkAccessEnabled: false })
      const backup = fs.readdirSync(tmpDir).find((name) => name.startsWith('settings.json.backup-'))
      expect(backup).toBeDefined()
      expect(fs.readFileSync(path.join(tmpDir, backup!), 'utf-8')).toBe(corrupt)
      expect(error).toHaveBeenCalledOnce()
      const message = String(error.mock.calls[0]?.[0])
      expect(message).toContain(settingsPath)
      expect(message).toContain(path.join(tmpDir, backup!))
    } finally {
      error.mockRestore()
    }
  })
})

it('stores default review instructions as a string and migrates older settings to an empty value', () => {
  expect(getGlobalSettings().reviewDefaultInstructions).toBe('')
  updateGlobalSettings({ reviewDefaultInstructions: 'Check migrations first' })
  expect(getGlobalSettings().reviewDefaultInstructions).toBe('Check migrations first')
  updateGlobalSettings({ reviewDefaultInstructions: 42 } as unknown as Partial<GlobalSettings>)
  expect(getGlobalSettings().reviewDefaultInstructions).toBe('Check migrations first')

  const migrated = runSettingsMigrations({ schemaVersion: 71, global: { editorCommand: 'keep' }, projects: [] })
  expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  expect(migrated.global.reviewDefaultInstructions).toBe('')
  expect(migrated.global.editorCommand).toBe('keep')
})

it('migrates v72 settings to v73 with Slack defaults', () => {
  const migrated = runSettingsMigrations({ schemaVersion: 72, global: { editorCommand: 'keep' }, projects: [] })
  expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  expect(migrated.global.slackEnabled).toBe(false)
  expect(migrated.global.slackAllowedUserIds).toEqual([])
  expect(migrated.global.editorCommand).toBe('keep')
})

it('defaults the agent workspace lifecycle switch to false and ignores non-booleans', () => {
  expect(getGlobalSettings().agentWorkspaceLifecycleEnabled).toBe(false)
  updateGlobalSettings({ agentWorkspaceLifecycleEnabled: true })
  expect(getGlobalSettings().agentWorkspaceLifecycleEnabled).toBe(true)
  updateGlobalSettings({ agentWorkspaceLifecycleEnabled: 'false' } as unknown as Partial<GlobalSettings>)
  expect(getGlobalSettings().agentWorkspaceLifecycleEnabled).toBe(true)
  updateGlobalSettings({ agentWorkspaceLifecycleEnabled: false })
  expect(getGlobalSettings().agentWorkspaceLifecycleEnabled).toBe(false)
})

it.each([undefined, false, true, 'true', 1])('migration v74 turns the lifecycle switch off (%s)', (value) => {
  const migrated = runSettingsMigrations({
    schemaVersion: 73,
    global: { agentWorkspaceLifecycleEnabled: value, editorCommand: 'keep' },
    projects: [],
  })
  expect(migrated.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION)
  expect(migrated.global.agentWorkspaceLifecycleEnabled).toBe(false)
  expect(migrated.global.editorCommand).toBe('keep')
})

it('defaults Slack compaction notices to off and persists an explicit opt-in', () => {
  const migrated = runSettingsMigrations({ schemaVersion: 75, global: { slackEnabled: true }, projects: [] })
  expect(migrated.global).toMatchObject({ slackEnabled: true, slackNotifyCompaction: false, slackNotifyErrors: false })
  updateGlobalSettings({ slackNotifyCompaction: true })
  updateGlobalSettings({ slackNotifyErrors: true })
  expect(getGlobalSettings()).toMatchObject({ slackNotifyCompaction: true, slackNotifyErrors: true })
})

it('validates and deduplicates slackAllowedUserIds on update', () => {
  expect(() => updateGlobalSettings({ slackAllowedUserIds: ['U012AB', 'U012AB', 'bad id'] })).toThrow(
    'Invalid Slack member ID: bad id',
  )
  expect(getGlobalSettings().slackAllowedUserIds).toEqual([])
  const saved = updateGlobalSettings({ slackEnabled: true, slackAllowedUserIds: ['U012AB', 'U012AB', 'W0ABC'] })
  expect(saved.slackEnabled).toBe(true)
  expect(saved.slackAllowedUserIds).toEqual(['U012AB', 'W0ABC'])
})

it('requires explicit bot IDs for decision cards after upgrade and validates the whole list on update', () => {
  const migrated = runSettingsMigrations({ schemaVersion: 78, global: { slackAllowedUserIds: ['UABC'] } })
  expect(migrated.global).toMatchObject({ slackCardBotIds: [], slackAllowedUserIds: ['UABC'] })
  expect(getGlobalSettings().slackCardBotIds).toEqual([])
  expect(updateGlobalSettings({ slackCardBotIds: ['B123', 'B123'] }).slackCardBotIds).toEqual(['B123'])
  expect(() => updateGlobalSettings({ slackCardBotIds: ['B123', 'UABC'] })).toThrow('Invalid Slack bot ID')
  expect(getGlobalSettings().slackCardBotIds).toEqual(['B123'])
  expect(updateGlobalSettings({ slackCardBotIds: [] }).slackCardBotIds).toEqual([])
})
