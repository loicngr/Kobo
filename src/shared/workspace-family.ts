export type WorkspaceFamilyAction = 'archive' | 'delete'

export interface WorkspaceFamilyMember {
  id: string
  name: string
  parentWorkspaceId: string | null
  workingBranch: string
  sourceBranch: string
  archivedAt: string | null
  sprintId: string | null
}

export interface WorkspaceFamilySnapshot {
  /** Direct parent first, up to the selected root. */
  ancestors: string[]
  /** Direct children expected to remain at this step. */
  children: string[]
}
