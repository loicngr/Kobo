import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPathInside } from './safe-path.js'

// Package root resolved from this file's location via pure path arithmetic
// (no filesystem calls, so this stays robust when tests mock `node:fs`).
// This file lives at `<root>/src/server/utils/paths.ts` in dev (tsx) and at
// `<root>/dist/server/utils/paths.js` in production (node) — both are exactly
// three directories deep from the package root.
//
// Do NOT move this file without updating the parent count. A unit test in
// src/__tests__/paths.test.ts verifies the result points at a directory that
// contains package.json.
const selfDir = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(selfDir, '..', '..', '..')

/**
 * Resolves a path inside the Kōbō package (e.g. compiled MCP server, built SPA).
 * Never use this for user data — those go through getKoboHome() / getDataDir().
 */
export function getPackageAssetPath(...parts: string[]): string {
  return path.join(packageRoot, ...parts)
}

// Dev-mode protection: when this module is loaded from its TypeScript source
// (i.e. via tsx/ts-node during development), automatically enforce the local
// data directory so production settings in ~/.config/kobo are never touched.
// Bypassed in Vitest (VITEST env var) so unit tests can exercise all paths.
let _devModeProtection: boolean = fileURLToPath(import.meta.url).endsWith('.ts') && !process.env.VITEST

/** Override the dev-mode protection flag. Used by tests only. */
export function _setDevModeProtection(value: boolean): void {
  _devModeProtection = value
}

/**
 * Resolves the Kōbō home directory for user data (DB, settings). Respects
 * KOBO_HOME when set, otherwise defaults to an XDG-compliant location under
 * ~/.config/kobo. The directory is NOT created here — callers are responsible
 * for mkdir before writing.
 *
 * Dev workflow: `npm run dev` sets KOBO_HOME=./data so local development uses
 * the repo-relative data/ directory and never touches the user's real home.
 * For stricter isolation, set KOBO_ENFORCE_LOCAL_HOME=1 to force local writes
 * to either KOBO_HOME (if provided) or <packageRoot>/data.
 *
 * Dev-mode auto-detection: when running from TypeScript source (tsx), the module
 * automatically enforces the local data directory even without env vars set.
 */
export function getKoboHome(): string {
  if (process.env.KOBO_ENFORCE_LOCAL_HOME === '1' || _devModeProtection) {
    if (process.env.KOBO_HOME) {
      return path.resolve(process.env.KOBO_HOME)
    }
    return getPackageAssetPath('data')
  }
  if (process.env.KOBO_HOME) {
    return path.resolve(process.env.KOBO_HOME)
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, 'kobo')
  }
  return path.join(os.homedir(), '.config', 'kobo')
}

/**
 * Same as getKoboHome(), but guarantees the directory exists on disk. Call this
 * before any filesystem write into the Kōbō home.
 */
export function ensureKoboHome(): string {
  const dir = getKoboHome()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  fs.chmodSync(dir, 0o700)
  return dir
}

/**
 * Absolute path to the SQLite database file under the Kōbō home.
 */
export function getDbPath(): string {
  return path.join(getKoboHome(), 'kobo.db')
}

/**
 * Absolute path to settings.json under the Kōbō home.
 */
export function getSettingsPath(): string {
  return path.join(getKoboHome(), 'settings.json')
}

/**
 * Absolute path to skills.json under the Kōbō home — cached list of Claude
 * Code slash commands discovered from system init events.
 */
export function getSkillsPath(): string {
  return path.join(getKoboHome(), 'skills.json')
}

/**
 * Absolute path to templates.json under the Kōbō home — user's personal
 * prompt templates library, editable via Settings > Templates.
 */
export function getTemplatesPath(): string {
  return path.join(getKoboHome(), 'templates.json')
}

/** Saved create-form presets. Same directory as templates.json and settings.json. */
export function getWorkspaceTemplatesPath(): string {
  return path.join(getKoboHome(), 'workspace-templates.json')
}

/**
 * Directory holding the user's imported notification sounds and their manifest.
 * Separate from the bundled tones shipped inside the SPA under `/sounds`.
 */
export function getCustomSoundsDir(): string {
  return path.join(getKoboHome(), 'sounds')
}

/** Directory holding the scratchpad files agents leave for the user, one per row of `scratchpad_files`. */
export function getScratchpadDir(): string {
  return path.join(getKoboHome(), 'scratchpad')
}

/**
 * Absolute path to the compiled MCP server entry (shipped in the published
 * package as dist/mcp-server/kobo-tasks-server.js). Returns null if not
 * present — callers (orchestrator) then fall back to the TS source for dev.
 *
 * `KOBO_ENFORCE_LOCAL_HOME=1` (set by `npm run dev`) forces the source path
 * even if a stale `dist/mcp-server/` from a prior `npm run build` is hanging
 * around. Without this guard, edits to `kobo-tasks-server.ts` are silently
 * ignored during dev (the orchestrator spawns the months-old compiled binary).
 */
export function getCompiledMcpServerPath(): string | null {
  if (process.env.KOBO_ENFORCE_LOCAL_HOME === '1') return null
  const compiled = getPackageAssetPath('dist', 'mcp-server', 'kobo-tasks-server.js')
  return fs.existsSync(compiled) ? compiled : null
}

/**
 * Absolute path to the MCP server TypeScript source (used in dev when the
 * compiled version is absent).
 */
export function getMcpServerSourcePath(): string {
  return getPackageAssetPath('src', 'mcp-server', 'kobo-tasks-server.ts')
}

/**
 * Returns the version string from the root package.json. The result is cached
 * after the first call so the file is only read once per process lifetime.
 */
let _cachedVersion: string | null = null
export function getPackageVersion(): string {
  if (_cachedVersion) return _cachedVersion
  const pkgPath = getPackageAssetPath('package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  _cachedVersion = pkg.version as string
  return _cachedVersion
}

/** Absolute path to the root CHANGELOG.md (read by the "What's new" dialog). */
export function getChangelogPath(): string {
  return getPackageAssetPath('CHANGELOG.md')
}

/**
 * Absolute path to the built Quasar PWA (src/client/dist/pwa). Returns null
 * if the SPA has not been built yet.
 */
export function getClientSpaPath(): string | null {
  const pwa = getPackageAssetPath('src', 'client', 'dist', 'pwa')
  return fs.existsSync(pwa) ? pwa : null
}

/**
 * The file to serve for a SPA request, or null for "404".
 *
 * Kept pure (dist path in, file path out) because the traversal guard that
 * used to live inline in index.ts once rejected `/` itself: the root resolves
 * to the dist directory exactly, which a `startsWith(dist + sep)` check does
 * not accept. `isPathInside` treats the root as inside, and this function has
 * a test for the one URL every install opens first.
 */
export function resolveSpaFile(clientDistPath: string, pathname: string): string | null {
  const root = path.resolve(clientDistPath)
  const candidate = path.resolve(root, `.${pathname}`)
  if (!isPathInside(root, candidate)) return null

  // Client-side routes and directories fall back to the shell.
  const file =
    fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory() ? candidate : path.join(root, 'index.html')
  return fs.existsSync(file) ? file : null
}
