import type { Workspace } from '../stores/workspace'

export const drawerSections = ['attention', 'running', 'idle', 'archived'] as const
export type DrawerSection = (typeof drawerSections)[number]

export interface WorkspaceNode {
  workspace: Workspace
  variant: DrawerSection
  children: WorkspaceNode[]
  selectedId: string | null
}

// A filtered or archived ancestor still determines the family's project.
export function workspaceFamilyProjectPaths(workspaces: Workspace[]) {
  const members = new Map(workspaces.map((ws) => [ws.id, ws]))
  const projects = new Map<string, string>()
  for (const workspace of members.values()) {
    if (projects.has(workspace.id)) continue
    const lineage = new Set<string>()
    let root = workspace
    while (root.parentWorkspaceId && !projects.has(root.id) && !lineage.has(root.id)) {
      lineage.add(root.id)
      const parent = members.get(root.parentWorkspaceId)
      if (!parent) break
      root = parent
    }
    const project = projects.get(root.id) ?? root.projectPath
    projects.set(root.id, project)
    for (const id of lineage) projects.set(id, project)
  }
  return projects
}

export function buildWorkspaceTree(
  rows: Workspace[],
  variants: Map<string, DrawerSection>,
  selectedId: string | null,
  familyProjects: ReadonlyMap<string, string> | null,
) {
  const nodes = new Map<string, WorkspaceNode>()
  const roots: WorkspaceNode[] = []
  for (const workspace of rows) {
    if (nodes.has(workspace.id)) continue
    nodes.set(workspace.id, {
      workspace,
      variant: variants.get(workspace.id) ?? 'archived',
      children: [],
      selectedId: workspace.id === selectedId ? selectedId : null,
    })
  }
  for (const node of nodes.values()) {
    const parent = nodes.get(node.workspace.parentWorkspaceId ?? '')
    // An archive or a filter must never hide an otherwise visible child.
    if (parent && (node.variant === 'archived') === (parent.variant === 'archived')) parent.children.push(node)
    else roots.push(node)
  }

  type Section = { roots: WorkspaceNode[]; count: number; selected: boolean }
  const projects = new Map<string, Map<DrawerSection, Section>>()
  for (const root of roots) {
    const counts = { attention: 0, running: 0, idle: 0, archived: 0 }
    const family = [root]
    for (const node of family) {
      counts[node.variant]++
      for (const child of node.children) family.push(child)
    }
    // A descendant waiting for input brings its family into Attention.
    const priority = drawerSections.find((id) => counts[id] > 0)!
    const path = familyProjects?.get(root.workspace.id) ?? ''
    let sections = projects.get(path)
    if (!sections) {
      sections = new Map()
      projects.set(path, sections)
    }
    let section = sections.get(priority)
    if (!section) {
      section = { roots: [], count: 0, selected: false }
      sections.set(priority, section)
    }
    section.roots.push(root)
    section.count += counts[priority]
    for (let i = family.length - 1; i >= 0; i--) {
      const node = family[i]!
      node.selectedId ??= node.children.find((child) => child.selectedId)?.selectedId ?? null
    }
    section.selected ||= !!root.selectedId
  }
  return projects
}
