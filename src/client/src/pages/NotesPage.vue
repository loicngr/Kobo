<template>
  <q-page class="q-pa-md notes-page">
    <div class="row items-center q-mb-md">
      <DrawerToggleButton class="q-mr-xs" />
      <q-btn flat dense round icon="arrow_back" :aria-label="$t('common.back')" @click="router.back()" />
      <h1 class="text-h6 q-ml-sm q-my-none">{{ $t('notes.pageTitle') }}</h1>
      <q-space />
      <TourReplayButton tour-id="notes" />
    </div>
    <q-tabs dense no-caps align="left" active-color="kobo-1" indicator-color="primary" class="q-mb-md">
      <q-route-tab :to="{ name: 'notes' }" replace :label="$t('notes.title')" data-tour="notes-tab" />
      <q-route-tab :to="{ name: 'scratchpad' }" replace :label="$t('scratchpad.title')" data-tour="scratchpad-tab" />
    </q-tabs>
    <ScratchpadPanel v-if="route.name === 'scratchpad'" />
    <NotesPanel v-else />
  </q-page>
</template>

<script setup lang="ts">
import DrawerToggleButton from 'src/components/DrawerToggleButton.vue'
import NotesPanel from 'src/components/NotesPanel.vue'
import ScratchpadPanel from 'src/components/ScratchpadPanel.vue'
import TourReplayButton from 'src/components/TourReplayButton.vue'
import { useTours } from 'src/composables/use-tours'
import { watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()
const { scheduleAutoRun } = useTours()
// Both tabs share this page, and the tour starts on the notes one.
watch(
  () => route.name,
  (name) => name === 'notes' && scheduleAutoRun('notes'),
  { immediate: true },
)
</script>

<style scoped>
.notes-page { max-width: 900px; margin: 0 auto; }
</style>
