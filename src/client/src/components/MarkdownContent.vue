<template>
  <div class="document-content" v-html="html" />
</template>

<script setup lang="ts">
import { renderChatMarkdown } from 'src/utils/render-chat-markdown'
import { computed } from 'vue'

const props = defineProps<{ source: string }>()
const html = computed(() => renderChatMarkdown(props.source))
</script>

<style lang="scss" scoped>
.document-content {
  font-size: 12px;
  color: var(--kobo-text-2);
  line-height: 1.6;
  overflow-wrap: break-word;

  // Quasar gives headings the line height of page titles.
  :deep(h1), :deep(h2), :deep(h3) { line-height: 1.4; }
  :deep(h1) { font-size: 16px; color: var(--kobo-text-2); margin: 16px 0 8px; }
  :deep(h2) { font-size: 14px; color: var(--kobo-text-2); margin: 14px 0 6px; }
  :deep(h3) { font-size: 13px; color: var(--kobo-text-2); margin: 12px 0 4px; }
  :deep(code) {
    background: var(--kobo-bg);
    padding: 1px 4px;
    border-radius: 3px;
    font-family: var(--kobo-font-mono);
    font-size: 11px;
  }
  :deep(pre) {
    background: var(--kobo-bg);
    padding: 8px 12px;
    border-radius: 6px;
    overflow-x: auto;
    font-size: 11px;
  }
  :deep(pre code) {
    background: none;
    padding: 0;
  }
  :deep(ul), :deep(ol) {
    padding-left: 20px;
  }
  :deep(li) {
    margin-bottom: 2px;
  }
  :deep(input[type="checkbox"]) {
    margin-right: 6px;
    pointer-events: none;
  }
  :deep(table) {
    border-collapse: collapse;
    width: 100%;
    font-size: 11px;
    margin: 8px 0;
  }
  :deep(th), :deep(td) {
    border: 1px solid var(--kobo-border-subtle);
    padding: 4px 8px;
    text-align: left;
  }
  :deep(th) {
    background: var(--kobo-bg);
    color: var(--kobo-text-2);
  }
  :deep(blockquote) {
    border-left: 3px solid var(--kobo-border-strong);
    margin: 8px 0;
    padding: 4px 12px;
    color: var(--kobo-text-3);
  }
  :deep(a) {
    color: var(--kobo-text-2);
  }
  :deep(hr) {
    border: none;
    border-top: 1px solid var(--kobo-border-subtle);
    margin: 12px 0;
  }
}
</style>
