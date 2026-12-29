const NOTE_TOOL = /(?:leave_note|update_note)_for_user$/

/** The note version an agent saved with this tool call, whatever the engine wraps the result in. */
export function savedNote(toolName: string, output: unknown): { id: string; updatedAt: string } | null {
  if (!NOTE_TOOL.test(toolName)) return null
  const content = (output as { content?: unknown } | null)?.content ?? output
  for (const block of Array.isArray(content) ? content : [{ text: content }]) {
    try {
      const { note_id, updated_at } = JSON.parse((block as { text: string }).text)
      if (typeof note_id === 'string' && typeof updated_at === 'string') return { id: note_id, updatedAt: updated_at }
    } catch {
      // Not the JSON result: an error text or another block.
    }
  }
  return null
}
