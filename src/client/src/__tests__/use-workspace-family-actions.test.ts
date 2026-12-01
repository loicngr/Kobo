import { beforeEach, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import type { WorkspaceFamilyMember } from '../../../shared/workspace-family'
import { useWorkspaceFamilyActions } from '../composables/use-workspace-family-actions'
import type { Workspace } from '../stores/workspace'

const mocks = vi.hoisted(() => ({
  dialog: vi.fn(),
  notify: vi.fn(),
  preview: vi.fn(),
  archive: vi.fn(),
  remove: vi.fn(),
  restore: vi.fn(),
  unsubscribe: vi.fn(),
}))
vi.mock('quasar', async (original) => ({ ...(await original<typeof import('quasar')>()), useQuasar: () => mocks }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ currentRoute: { value: { name: 'dashboard' } } }) }))
vi.mock('../utils/api', () => ({ apiFetch: mocks.preview }))
vi.mock('../stores/websocket', () => ({ useWebSocketStore: () => mocks }))
vi.mock('../stores/workspace', () => ({
  useWorkspaceStore: () => ({
    archiveWorkspace: mocks.archive,
    deleteWorkspace: mocks.remove,
    unarchiveWorkspace: mocks.restore,
  }),
}))

function member(id: string, parentWorkspaceId: string | null, archivedAt: string | null = null): WorkspaceFamilyMember {
  return {
    id,
    name: id,
    parentWorkspaceId,
    workingBranch: `run/${id}`,
    sourceBranch: 'main',
    sprintId: null,
    archivedAt,
  }
}
const parent = member('parent', null)
const child = member('child', 'parent')
const leaf = member('leaf', 'child')
const other = member('other', 'parent')
const family = [leaf, child, other, parent]
function handle(action: 'archive' | 'delete') {
  return useWorkspaceFamilyActions().handleFamilyAction(action, [parent as Workspace])
}
function choose(includeDescendants: boolean | null, deleteBranches = false, remote = deleteBranches) {
  mocks.dialog.mockImplementation(() => ({
    onOk(fn: (choice: unknown) => void) {
      if (includeDescendants !== null)
        fn({ includeDescendants, deleteLocalBranch: deleteBranches, deleteRemoteBranch: remote })
      return this
    },
    onDismiss(fn: () => void) {
      fn()
      return this
    },
  }))
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.preview.mockResolvedValue({ members: family })
  mocks.remove.mockResolvedValue({ warnings: [] })
})
it('keeps the existing action for a selection without additional targets', async () => {
  mocks.preview.mockResolvedValue({ members: [parent] })
  expect(await handle('archive')).toEqual({ handled: false, completedIds: [] })
  expect(mocks.dialog).not.toHaveBeenCalled()
})
it('confirms the parent when all its descendants are already archived', async () => {
  mocks.preview.mockResolvedValue({ members: [{ ...child, archivedAt: '2026-03-01' }, parent] })
  choose(false)
  expect((await handle('archive')).completedIds).toEqual(['parent'])
  expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('parent', { ancestors: [], children: ['child'] })
})
it('does not mutate or fall back on cancel or on a failed preview', async () => {
  choose(null)
  expect(await handle('delete')).toEqual({ handled: true, completedIds: [] })
  mocks.preview.mockRejectedValue(new Error('offline'))
  expect(await handle('delete')).toEqual({ handled: true, completedIds: [] })
  expect(mocks.remove).not.toHaveBeenCalled()
})
it('can delete the initial parent alone using its confirmed snapshot', async () => {
  choose(false, true)
  expect((await handle('delete')).completedIds).toEqual(['parent'])
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith('parent', {
    confirmationBranch: parent.workingBranch,
    expectedArchivedAt: null,
    expectedSprintId: null,
    family: { ancestors: [], children: ['child', 'other'] },
    deleteLocalBranch: false,
    deleteRemoteBranch: false,
  })
})
it('keeps related selections in leaf-first order when every eligible workspace is already selected', async () => {
  mocks.preview.mockResolvedValue({ members: [child, parent] })
  mocks.remove.mockRejectedValueOnce(new Error('busy'))
  choose(false)
  const { completedIds, handled } = await useWorkspaceFamilyActions().handleFamilyAction('delete', [
    parent,
    child,
  ] as Workspace[])
  expect(handled).toBe(true)
  expect(completedIds).toEqual([])
  expect(mocks.remove.mock.calls.map(([id]) => id)).toEqual(['child'])
})
it('never sends remote-only branch deletion from a family dialog', async () => {
  choose(false, false, true)
  await useWorkspaceFamilyActions().handleFamilyAction('delete', [parent as Workspace], { deleteLocalBranch: true })
  expect(mocks.remove).toHaveBeenCalledWith(
    'parent',
    expect.objectContaining({ deleteRemoteBranch: false, deleteLocalBranch: false }),
  )
})
it('blocks double clicks and closes an unconfirmed dialog when the caller unmounts', async () => {
  let dismiss!: () => void
  const hide = vi.fn(() => dismiss())
  mocks.dialog.mockImplementation(() => ({
    onOk() {
      return this
    },
    onDismiss(fn: () => void) {
      dismiss = fn
      return this
    },
    hide,
  }))
  const scope = effectScope()
  const { handleFamilyAction } = scope.run(useWorkspaceFamilyActions)!
  const first = handleFamilyAction('delete', [parent as Workspace])
  expect(await handleFamilyAction('delete', [parent as Workspace])).toEqual({ handled: true, completedIds: [] })
  expect(mocks.preview).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(mocks.dialog).toHaveBeenCalledOnce())
  scope.stop()
  expect(hide).toHaveBeenCalledOnce()
  expect((await first).completedIds).toEqual([])
  expect(mocks.remove).not.toHaveBeenCalled()
})
it('skips ancestors of a failed grandchild but completes independent siblings', async () => {
  choose(true)
  mocks.remove.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce({ warnings: ['kept worktree'] })
  expect((await handle('delete')).completedIds).toEqual(['other'])
  expect(mocks.remove.mock.calls.map(([id]) => id)).toEqual(['leaf', 'other'])
  expect(mocks.dialog.mock.lastCall?.[0].message).toContain('busy')
  expect(mocks.dialog.mock.lastCall?.[0].message).toContain('kept worktree')
})
it('traverses archived intermediates, then undoes just the new archives', async () => {
  mocks.preview.mockResolvedValue({ members: [leaf, { ...child, archivedAt: '2026-03-01' }, parent] })
  choose(true)
  expect((await handle('archive')).completedIds).toEqual(['leaf', 'parent'])
  expect(mocks.archive.mock.calls).toEqual([
    ['leaf', { ancestors: ['child', 'parent'], children: [] }],
    ['parent', { ancestors: [], children: ['child'] }],
  ])
  await mocks.notify.mock.lastCall?.[0].actions[0].handler()
  expect(mocks.restore.mock.calls).toEqual([['parent'], ['leaf']])
})
it.each(['archive state', 'new descendant'])('rejects a changed %s after confirmation', async (change) => {
  choose(true)
  const changed =
    change === 'archive state'
      ? [{ ...leaf, archivedAt: 'restored' }, child, other, parent]
      : [member('new', 'child'), ...family]
  mocks.preview.mockResolvedValueOnce({ members: family }).mockResolvedValueOnce({ members: changed })
  expect((await handle('delete')).completedIds).toEqual([])
  expect(mocks.remove).not.toHaveBeenCalled()
})

it('confirms the whole lineage and the children left after earlier deletions', async () => {
  choose(true)
  const onProgress = vi.fn()
  await useWorkspaceFamilyActions().handleFamilyAction('delete', [parent as Workspace], { onProgress })
  expect(mocks.remove.mock.calls.map(([id, options]) => [id, options.family])).toEqual([
    ['leaf', { ancestors: ['child', 'parent'], children: [] }],
    ['child', { ancestors: ['parent'], children: [] }],
    ['other', { ancestors: ['parent'], children: [] }],
    ['parent', { ancestors: [], children: [] }],
  ])
  expect(onProgress.mock.calls).toEqual([
    [1, 4, 'leaf'],
    [2, 4, 'child'],
    [3, 4, 'other'],
    [4, 4, 'parent'],
  ])
})
