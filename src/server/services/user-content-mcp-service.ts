import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { PinnedMessage } from '../../shared/pinned-messages.js'
import { SCRATCHPAD_CONTENT_LIMIT, SCRATCHPAD_SHARE_DAYS, type ScratchpadFile } from '../../shared/scratchpad.js'
import { USER_CONTENT_TOOLS } from '../../shared/user-content-tools.js'
import type { UserNote } from '../../shared/user-notes.js'
import { getBackendPort } from './agent/orchestrator.js'
import { listPinnedMessages, PinnedMessageError, pinAgentMessage, unpinAgentMessage } from './pinned-message-service.js'
import {
  deleteScratchpadFile,
  getScratchpadFile,
  listScratchpadFiles,
  readScratchpadText,
  ScratchpadError,
  saveScratchpadFile,
  saveScratchpadFromWorktree,
} from './scratchpad-service.js'
import { createShareLink } from './scratchpad-share-link.js'
import {
  createUserNote,
  deleteUserNote,
  listUserNotes,
  readScopedNote,
  UserNoteError,
  updateUserNote,
} from './user-note-service.js'

class ToolInputError extends Error {}

const noteView = (note: UserNote) => ({
  note_id: note.id,
  title: note.title,
  body: note.body,
  importance: note.importance,
  read: note.readAt !== null,
  updated_at: note.updatedAt,
})
const pinView = (pin: PinnedMessage) => ({
  pin_id: pin.id,
  preview: pin.preview,
  speaker: pin.speaker,
  pinned_by: pin.pinnedBy,
  message_created_at: pin.messageCreatedAt,
})
const fileView = (file: ScratchpadFile, workspaceId: string) => ({
  file_id: file.id,
  name: file.name,
  description: file.description,
  kind: file.kind,
  size: file.size,
  workspace: file.workspaceName,
  mine: file.workspaceId === workspaceId,
  shared: file.share !== null,
  updated_at: file.updatedAt,
})

function shareLink(args: Record<string, unknown>, workspaceId: string) {
  const fileId = text(args, 'file_id', 64)
  const noteId = text(args, 'note_id', 64)
  if ((fileId === undefined) === (noteId === undefined)) throw new ToolInputError('Give either file_id or note_id')
  const days = args.days ?? 7
  // Checked before a note is copied. Only the user can create a link without a time limit.
  if (args.days === null || !(SCRATCHPAD_SHARE_DAYS as readonly unknown[]).includes(days))
    throw new ToolInputError(`Invalid argument: days (${SCRATCHPAD_SHARE_DAYS.join(', ')})`)
  let id = fileId
  if (noteId !== undefined) {
    const note = readScopedNote(noteId, workspaceId)
    id = saveScratchpadFile(
      {
        name: `${note.title.replace(/[\\/]/g, '-').slice(0, 150)}.md`,
        data: Buffer.from(`# ${note.title}\n\n${note.body}\n`),
      },
      workspaceId,
    ).id
  }
  const link = createShareLink(id as string, days, workspaceId)
  return {
    url: `${link.baseUrl ?? `http://localhost:${getBackendPort()}`}${link.path}`,
    expires_at: link.file.share?.expiresAt,
    this_device_only: link.baseUrl === null,
    file_id: link.file.id,
    name: link.file.name,
  }
}

function text(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new ToolInputError(`Invalid argument: ${key} (1 to ${max} characters)`)
  return value
}
function requiredId(args: Record<string, unknown>, key: string): string {
  const value = text(args, key, 64)
  if (!value) throw new ToolInputError(`Missing argument: ${key}`)
  return value
}
function integer(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = args[key] ?? fallback
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
    throw new ToolInputError(`Invalid argument: ${key}`)
  return value as number
}

async function run(
  name: string,
  args: Record<string, unknown>,
  caller: { workspaceId: string; sessionId: string },
  assertActive?: () => void,
) {
  const { workspaceId } = caller
  const page = () => ({
    limit: integer(args, 'limit', 20, 1, 100),
    offset: integer(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER),
  })
  switch (name) {
    case 'leave_note_for_user':
      return noteView(createUserNote(args, caller))
    case 'update_note_for_user': {
      const { note_id: _, ...fields } = args
      return noteView(updateUserNote(requiredId(args, 'note_id'), fields, workspaceId))
    }
    case 'delete_note_for_user':
      deleteUserNote(requiredId(args, 'note_id'), workspaceId)
      return { deleted: true }
    case 'list_notes_for_user': {
      const { notes, hasMore } = listUserNotes({ workspaceId, ...page() })
      return { notes: notes.map(noteView), has_more: hasMore }
    }
    case 'pin_message':
      return pinView(pinAgentMessage(caller, text(args, 'text', 500)))
    case 'unpin_message':
      unpinAgentMessage(workspaceId, requiredId(args, 'pin_id'))
      return { unpinned: true }
    case 'list_pinned_messages': {
      const { pins, hasMore } = listPinnedMessages({ workspaceId, ...page() })
      return { pins: pins.map(pinView), has_more: hasMore }
    }
    case 'save_scratchpad_file': {
      const content = text(args, 'content', SCRATCHPAD_CONTENT_LIMIT)
      const path = text(args, 'path', 1024)
      if ((content === undefined) === (path === undefined)) throw new ToolInputError('Give either content or path')
      if (args.description !== undefined && typeof args.description !== 'string')
        throw new ToolInputError('Invalid argument: description')
      const fileId = text(args, 'file_id', 64)
      const fields = {
        ...(fileId ? { id: fileId } : {}),
        ...(args.description === undefined ? {} : { description: args.description }),
      }
      const fileName = text(args, 'name', 1024) ?? (fileId ? getScratchpadFile(fileId).name : undefined)
      if (path !== undefined)
        return fileView(
          await saveScratchpadFromWorktree(
            { ...fields, ...(fileName ? { name: fileName } : {}), path },
            workspaceId,
            assertActive,
          ),
          workspaceId,
        )
      if (!fileName) throw new ToolInputError('Missing argument: name')
      return fileView(
        saveScratchpadFile({ ...fields, name: fileName, data: Buffer.from(content as string) }, workspaceId),
        workspaceId,
      )
    }
    case 'list_scratchpad_files': {
      const { files, hasMore } = listScratchpadFiles(page())
      return { files: files.map((file) => fileView(file, workspaceId)), has_more: hasMore }
    }
    case 'read_scratchpad_file': {
      const slice = readScratchpadText(
        requiredId(args, 'file_id'),
        integer(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER),
        integer(args, 'limit', 20_000, 1, 50_000),
      )
      return { content: slice.content, total: slice.total, next_offset: slice.nextOffset }
    }
    case 'create_share_link':
      return shareLink(args, workspaceId)
    case 'delete_scratchpad_file':
      deleteScratchpadFile(requiredId(args, 'file_id'), workspaceId)
      return { deleted: true }
    default:
      throw new ToolInputError(`Unknown tool: ${name}`)
  }
}

/** The caller comes from the launch capability; arguments cannot select another workspace. */
export async function executeUserContentTool(
  name: string,
  input: unknown,
  caller: { workspaceId: string; sessionId: string },
  /** Throws once the launch is revoked; checked again after slow reads. */
  assertActive?: () => void,
): Promise<CallToolResult> {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ToolInputError('Expected an object')
    const known = USER_CONTENT_TOOLS.find((tool) => tool.name === name)?.inputSchema.properties ?? {}
    const unknown = Object.keys(input).find((key) => !Object.hasOwn(known, key))
    if (unknown) throw new ToolInputError(`Unknown argument: ${unknown}`)
    return {
      content: [
        { type: 'text', text: JSON.stringify(await run(name, input as Record<string, unknown>, caller, assertActive)) },
      ],
    }
  } catch (error) {
    const expected =
      error instanceof ToolInputError ||
      error instanceof UserNoteError ||
      error instanceof PinnedMessageError ||
      error instanceof ScratchpadError
    if (!expected) console.error(`[user-content] ${name} failed`, error)
    return {
      isError: true,
      content: [{ type: 'text', text: expected ? error.message : 'Kōbō could not complete this request' }],
    }
  }
}
