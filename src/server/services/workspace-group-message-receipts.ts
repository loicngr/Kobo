import type { GroupMessageBatch, GroupMessageRecipient } from '../../shared/workspace-group-messages.js'
import { getDb } from '../db/index.js'

export function getGroupMessageBatch(id: string): GroupMessageBatch | undefined {
  const row = getDb().prepare('SELECT receipt_json FROM workspace_message_batches WHERE id=?').get(id) as
    | { receipt_json: string }
    | undefined
  return row ? (JSON.parse(row.receipt_json) as GroupMessageBatch) : undefined
}

export function updateRecipient(
  id: string,
  workspaceId: string,
  state: GroupMessageRecipient['state'],
  error?: string,
): void {
  const batch = getGroupMessageBatch(id)
  if (!batch) throw new Error('Group message receipt is unavailable')
  const recipient = batch.recipients.find((item) => item.workspaceId === workspaceId)!
  recipient.state = state
  if (error) recipient.error = error.slice(0, 1000)
  else delete recipient.error
  batch.complete = batch.recipients.every((item) => item.state !== 'pending' && item.state !== 'sending')
  getDb().prepare('UPDATE workspace_message_batches SET receipt_json=? WHERE id=?').run(JSON.stringify(batch), id)
}
