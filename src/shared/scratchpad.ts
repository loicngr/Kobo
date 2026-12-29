export type ScratchpadKind = 'markdown' | 'text' | 'image' | 'binary'
export const SCRATCHPAD_NAME_LIMIT = 200
export const SCRATCHPAD_DESCRIPTION_LIMIT = 500
export const SCRATCHPAD_FILE_BYTES = 50 * 1024 * 1024
export const SCRATCHPAD_TOTAL_BYTES = 1024 * 1024 * 1024
/** Inline tool content; larger files are copied from the worktree with `path`. */
export const SCRATCHPAD_CONTENT_LIMIT = 500_000
/** Text shown in the page; copy and download always give the whole file. */
export const SCRATCHPAD_PREVIEW_CHARS = 200_000
export const SCRATCHPAD_SHARE_DAYS = [1, 7, 30] as const

export interface ScratchpadFile {
  id: string
  workspaceId: string | null
  workspaceName: string | null
  name: string
  description: string
  kind: ScratchpadKind
  size: number
  createdAt: string
  updatedAt: string
  /** The link itself is shown once, at creation: only its hash is stored. */
  share: { createdAt: string; expiresAt: string | null } | null
}

export interface ScratchpadShareLink {
  file: ScratchpadFile
  path: string
  /** Address other devices can use, when Kōbō knows one. */
  baseUrl: string | null
  /** True while network access is off: the link opens on this device only. */
  localOnly: boolean
}

export interface ScratchpadFilesPage {
  files: ScratchpadFile[]
  hasMore: boolean
}
