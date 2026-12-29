export const NOTE_IMPORTANCES = ['normal', 'important'] as const
export type NoteImportance = (typeof NOTE_IMPORTANCES)[number]
export const NOTE_TITLE_LIMIT = 200
export const NOTE_BODY_LIMIT = 20_000
/** Keeps a looping agent from burying the messages it leaves for the user. */
export const AGENT_NOTES_PER_WORKSPACE = 200

export interface UserNote {
  id: string
  workspaceId: string | null
  /** Kept after the workspace is deleted, so the note still says where it came from. */
  workspaceName: string | null
  sessionId: string | null
  author: 'user' | 'agent'
  title: string
  body: string
  importance: NoteImportance
  createdAt: string
  updatedAt: string
  readAt: string | null
}

export interface UserNotesPage {
  notes: UserNote[]
  hasMore: boolean
  unread: number
  /** Workspaces without unread notes are absent. */
  unreadByWorkspace: Record<string, number>
}

/** Payload of the global `notes:changed` event; `note` is set when an agent leaves or changes a note. */
export interface NotesChangedPayload {
  unread: number
  note?: Pick<UserNote, 'id' | 'workspaceId' | 'workspaceName' | 'title' | 'importance'>
}
