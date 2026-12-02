<template>
  <slot :node="branch" />
  <template v-if="branch.children.length">
    <button
      :id="`${panelId}-toggle`"
      type="button"
      class="wl-children-toggle row items-center text-caption"
      :aria-expanded="expanded"
      :aria-controls="panelId"
      :aria-label="`${branch.workspace.name} · ${childLabel}`"
      @click="emit('expanded', branch.workspace.id, !expanded)"
    >
      <q-icon :name="expanded ? 'expand_more' : 'chevron_right'" size="xs" aria-hidden="true" />
      {{ childLabel }}
    </button>
    <div :id="panelId" class="wl-children" role="group" :aria-labelledby="`${panelId}-toggle`" :hidden="!expanded">
      <WorkspaceTreeBranch
        v-for="child in branch.children"
        :key="child.workspace.id"
        :branch="child"
        :query="query"
        :collapsed="collapsed"
        @expanded="(id, open) => emit('expanded', id, open)"
      >
        <template #default="{ node }"><slot :node="node" /></template>
      </WorkspaceTreeBranch>
    </div>
  </template>
</template>

<script setup lang="ts">
import type { WorkspaceNode } from 'src/utils/workspace-tree'
import { computed, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'

defineOptions({ name: 'WorkspaceTreeBranch' })
const props = defineProps<{ branch: WorkspaceNode; query: string; collapsed: ReadonlySet<string> }>()
const emit = defineEmits<{ expanded: [id: string, open: boolean] }>()
defineSlots<{ default(props: { node: WorkspaceNode }): unknown }>()
const { t } = useI18n()
const childLabel = computed(() => t('workspaceList.children', props.branch.children.length))
const panelId = useId()
const expanded = computed(() => !props.collapsed.has(props.branch.workspace.id))
watch(
  [() => props.branch.selectedId, () => props.query],
  ([selected, query]) => {
    if (!expanded.value && ((selected && selected !== props.branch.workspace.id) || query)) {
      emit('expanded', props.branch.workspace.id, true)
    }
  },
  { immediate: true },
)
</script>

<style scoped>
.wl-children-toggle {
  border: 0;
  background: transparent;
  color: var(--kobo-text-2);
  margin-inline-start: var(--kobo-space-xs);
  padding: var(--kobo-space-xs) var(--kobo-space-sm);
  cursor: pointer;
}
.wl-children-toggle:hover { background: var(--kobo-hover); }
.wl-children-toggle:focus-visible { outline: 2px solid var(--kobo-accent); }
.wl-children {
  margin-inline-start: var(--kobo-space-md);
  border-inline-start: 1px solid var(--kobo-border);
}
.wl-children:not(:last-child) {
  margin-bottom: var(--kobo-space-xs);
}
</style>
