import type { WorkspaceFamilyMember, WorkspaceFamilySnapshot } from '../../shared/workspace-family.js'
import { getDb } from '../db/index.js'
import { reserveWorkspaceLifecycle } from '../utils/workspace-lifecycle-guard.js'

/** Snapshot all branches of the selection once, then order them from leaves to roots. */
export function getWorkspaceFamily(workspaceIds: string[]): WorkspaceFamilyMember[] | null {
  const members = getDb()
    .prepare(`
      WITH RECURSIVE family(id) AS (
        SELECT value FROM json_each(?)
        UNION
        SELECT w.id FROM workspaces w JOIN family f ON w.parent_workspace_id = f.id
      ), ordered(id, depth) AS (
        SELECT id, 0 FROM workspaces WHERE id IN family
          AND (parent_workspace_id IS NULL OR parent_workspace_id NOT IN family)
        UNION ALL
        SELECT w.id, o.depth + 1 FROM workspaces w JOIN ordered o ON w.parent_workspace_id = o.id
      )
      SELECT w.id, w.name, w.parent_workspace_id AS parentWorkspaceId, w.working_branch AS workingBranch,
             w.source_branch AS sourceBranch, w.archived_at AS archivedAt, w.sprint_id AS sprintId
        -- Keep the family as the outer loop so a small selection avoids scanning every workspace.
        FROM ordered CROSS JOIN workspaces w USING (id)
        ORDER BY ordered.depth DESC, w.name, w.id
    `)
    .all(JSON.stringify(workspaceIds)) as WorkspaceFamilyMember[]
  const found = new Set(members.map((member) => member.id))
  return workspaceIds.every((id) => found.has(id)) ? members : null
}

export function isWorkspaceDescendantOf(id: string, ancestorId: string): boolean {
  return !!getDb()
    .prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT parent_workspace_id FROM workspaces WHERE id = ?
      UNION
      SELECT w.parent_workspace_id FROM workspaces w JOIN ancestors a ON w.id = a.id
    ) SELECT 1 FROM ancestors WHERE id = ? LIMIT 1`)
    .get(id, ancestorId)
}

/** Only challenge an MCP caller about relationships visible within its workspace grant. */
export function hasVisibleWorkspaceChildren(id: string, workspaceIds?: string[]): boolean {
  const grant = workspaceIds === undefined ? null : JSON.stringify(workspaceIds)
  return !!getDb()
    .prepare(`SELECT 1 FROM workspaces WHERE parent_workspace_id = ?
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) LIMIT 1`)
    .get(id, grant, grant)
}

export interface WorkspaceFamilyMutation {
  family?: WorkspaceFamilySnapshot
  confirmParentOnly?: boolean
}

export function validFamilyMutation(value: WorkspaceFamilyMutation): boolean {
  const validIds = (ids: unknown): ids is string[] =>
    Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id)) &&
    new Set(ids).size === ids.length
  return (
    (value.confirmParentOnly === undefined || typeof value.confirmParentOnly === 'boolean') &&
    (value.family === undefined ||
      (!!value.family &&
        !value.confirmParentOnly &&
        validIds(value.family.ancestors) &&
        validIds(value.family.children)))
  )
}

export class WorkspaceFamilyConflictError extends Error {
  readonly code = 'confirm-family'
  constructor(message = 'The workspace family changed. Review the current selection and retry.') {
    super(message)
  }
}

/** The caller holds the target guard. Pin its confirmed ancestors through teardown so a concurrent delete cannot detach it. */
export async function withConfirmedWorkspaceFamily<T>(
  id: string,
  options: WorkspaceFamilyMutation,
  visibleWorkspaceIds: string[] | undefined,
  action: () => Promise<T>,
): Promise<T> {
  const { family } = options
  if (!family) {
    if (!options.confirmParentOnly && hasVisibleWorkspaceChildren(id, visibleWorkspaceIds))
      throw new WorkspaceFamilyConflictError('This workspace has children. Review the family before continuing.')
    return action()
  }

  const releases: Array<() => void> = []
  try {
    let child = id
    for (const ancestor of family.ancestors) {
      const row = getDb().prepare('SELECT parent_workspace_id FROM workspaces WHERE id = ?').get(child) as
        | { parent_workspace_id: string | null }
        | undefined
      if (row?.parent_workspace_id !== ancestor) throw new WorkspaceFamilyConflictError()
      releases.push(reserveWorkspaceLifecycle(ancestor).release)
      child = ancestor
    }

    const children = getDb().prepare('SELECT id FROM workspaces WHERE parent_workspace_id = ?').all(id) as {
      id: string
    }[]
    const expected = new Set(family.children)
    if (expected.size !== children.length || children.some((child) => !expected.has(child.id))) {
      throw new WorkspaceFamilyConflictError()
    }
    return await action()
  } finally {
    for (const release of releases) release()
  }
}
