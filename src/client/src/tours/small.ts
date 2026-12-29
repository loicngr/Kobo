import { anchorPresent } from './dom'
import type { TourDefinition } from './types'

export const notesTour: TourDefinition = {
  id: 'notes',
  route: 'notes',
  i18nKey: 'tours.notes',
  steps: [
    { id: 'notes-inbox', anchor: 'notes-tab', i18nKey: 'tours.notes.inbox' },
    { id: 'notes-new', anchor: 'notes-new', i18nKey: 'tours.notes.new' },
    { id: 'notes-scratchpad', anchor: 'scratchpad-tab', i18nKey: 'tours.notes.scratchpad' },
  ],
}

export const healthTour: TourDefinition = {
  id: 'health',
  route: 'health',
  i18nKey: 'tours.health',
  steps: [
    { id: 'health-checks', anchor: 'health-checks', i18nKey: 'tours.health.checks' },
    { id: 'health-active', anchor: 'health-active', i18nKey: 'tours.health.active' },
  ],
}

export const searchTour: TourDefinition = {
  id: 'search',
  route: 'search',
  i18nKey: 'tours.search',
  steps: [
    { id: 'search-input', anchor: 'search-input', i18nKey: 'tours.search.input' },
    { id: 'search-archived', anchor: 'search-archived', i18nKey: 'tours.search.archived' },
  ],
}

export const changelogTour: TourDefinition = {
  id: 'changelog',
  route: 'changelog',
  i18nKey: 'tours.changelog',
  steps: [
    { id: 'changelog-list', anchor: 'changelog-list', i18nKey: 'tours.changelog.list' },
    {
      id: 'changelog-update',
      anchor: 'changelog-update',
      i18nKey: 'tours.changelog.update',
      gate: 'dom',
      when: () => anchorPresent('changelog-update'),
    },
  ],
}
