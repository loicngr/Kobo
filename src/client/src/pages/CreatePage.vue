<template>
  <q-page class="create-page">
    <DrawerToggleButton class="create-page__drawer-toggle" />
    <div class="create-inner q-mx-auto">
      <header class="q-mb-lg">
        <div class="row items-center">
          <h1 class="create-title text-weight-bold text-kobo-1">{{ $t('createPage.title') }}</h1>
          <q-space />
          <TourReplayButton tour-id="create" />
        </div>
        <div class="text-body1 text-kobo-2 q-mt-xs">{{ $t('createPage.subtitle') }}</div>
      </header>

      <!-- Templates: pick one to prefill, or save the current form as one. -->
      <div class="row items-center q-col-gutter-sm q-mb-md" data-tour="create-template">
        <div class="col-12 col-sm-8">
          <q-select
            :model-value="selectedTemplateId"
            :options="templateOptions"
            dark
            dense
            outlined
            stack-label
            emit-value
            map-options
            option-value="value"
            option-label="label"
            :label="$t('createPage.fromTemplate')"
            :loading="workspaceTemplatesStore.loading"
            :disable="templateOptions.length <= 1"
            @update:model-value="onTemplateSelected"
          />
        </div>
        <div class="col-12 col-sm-4">
          <q-btn
            flat
            no-caps
            dense
            icon="bookmark_add"
            color="kobo-2"
            :label="$t('createPage.saveAsTemplate')"
            @click="saveTemplateDialog = true"
          />
        </div>
      </div>

      <q-banner v-if="duplicatedFrom" dense dark class="bg-kobo-surface q-mb-md">
        {{ $t('createPage.duplicatedFrom', { name: duplicatedFrom }) }}
        <template #action>
          <q-btn flat dense icon="close" color="kobo-2" :aria-label="$t('common.close')" @click="duplicatedFrom = null" />
        </template>
      </q-banner>

      <q-dialog v-model="saveTemplateDialog">
        <q-card dark style="min-width: 360px; background: var(--kobo-surface);">
          <q-card-section>
            <div class="text-h6">{{ $t('createPage.saveTemplateTitle') }}</div>
          </q-card-section>
          <q-card-section class="q-pt-none">
            <q-input
              v-model="saveTemplateName"
              dark
              dense
              outlined
              autofocus
              :label="$t('createPage.saveTemplateName')"
              @keyup.enter="!savingTemplate && saveAsTemplate()"
            />
          </q-card-section>
          <q-card-actions align="right">
            <q-btn flat :label="$t('common.cancel')" color="kobo-2" @click="saveTemplateDialog = false" />
            <q-btn
              flat
              :label="$t('common.save')"
              color="primary"
              :loading="savingTemplate"
              :disable="!saveTemplateName.trim()"
              @click="saveAsTemplate"
            />
          </q-card-actions>
        </q-card>
      </q-dialog>

      <!-- Resolved setup-script overrides are shown beside the form and reused in its payload. -->
      <div v-if="resolvedOverrides.applied.length > 0" class="create-page__overrides q-mb-lg">
        <div class="create-page__overrides-title text-caption">
          <q-icon name="info" size="16px" />
          {{ $t('createPage.override.title') }}
        </div>
        <div v-for="id in resolvedOverrides.applied" :key="id" class="create-page__overrides-item text-caption">
          {{ $t(`createPage.override.${id}`) }}
        </div>
      </div>

      <div class="create-sections column">
        <q-card flat bordered class="create-section-card" data-tour="create-mission">
          <q-card-section class="row items-start no-wrap q-gutter-md">
            <q-icon name="assignment" size="24px" class="text-kobo-3" />
            <div>
              <div class="text-subtitle1 text-weight-medium text-kobo-1">{{ $t('createPage.sectionMission') }}</div>
              <div class="text-body2 text-kobo-3">{{ $t('createPage.sectionMissionHint') }}</div>
            </div>
          </q-card-section>

          <q-separator dark />

          <q-card-section class="column q-gutter-y-md">
            <q-select v-if="showSprints" data-tour="create-sprint" v-model="sprintId" :options="sprintOptions" :disable="creatingSprint || submitting" :label="$t('sprints.label')" dark dense outlined emit-value map-options>
              <template #append>
                <q-btn flat round dense icon="add" :loading="creatingSprint" :disable="submitting" :aria-label="$t('sprints.create')"
                  @click.stop="createSprint">
                  <q-tooltip>{{ $t('sprints.create') }}</q-tooltip>
                </q-btn>
              </template>
            </q-select>
            <q-input
              ref="nameFieldRef"
              v-model="workspaceName"
              dark
              dense
              outlined
              stack-label
              :error="fieldError === 'name'"
              :error-message="fieldErrorMessage"
              :label="$t('createPage.workspaceNameLabel')"
              :placeholder="useNotion && isValidNotionUrl ? $t('createPage.workspaceName') : $t('createPage.workspaceNamePlaceholder')"
            />

            <CreationAttachments v-model="creationAttachments" :disabled="submitting">
              <div class="card-textarea-wrap">
                <q-input
                  ref="descriptionRef"
                  v-model="description"
                  dark
                  dense
                  outlined
                  stack-label
                  type="textarea"
                  autogrow
                  :rows="6"
                  :error="fieldError === 'description'"
                  :error-message="fieldErrorMessage"
                  :label="$t('createPage.descriptionLabel')"
                  :placeholder="useNotion ? $t('createPage.instructions') : $t('createPage.instructionsPlaceholder')"
                  class="create-textarea"
                  @keydown="onDescriptionKeydown"
                  @keydown.ctrl.enter.prevent="handleCreate"
                  @keydown.meta.enter.prevent="handleCreate"
                >
                  <template #append>
                    <div class="column items-center self-end q-pb-xs">
                      <q-spinner-dots v-if="isCreateVoiceTranscribing" size="18px" color="amber-6" />
                      <q-btn
                        flat
                        dense
                        round
                        size="sm"
                        :icon="isCreateVoiceTranscribing ? 'hourglass_top' : isCreateVoiceRecording ? 'mic' : 'mic_none'"
                        :aria-label="isCreateVoiceTranscribing ? t('voice.transcribing') : isCreateVoiceRecording ? t('voice.recording') : t('voice.holdToTalk')"
                        :color="isCreateVoiceRecording ? 'red-5' : isCreateVoiceTranscribing ? 'amber-6' : 'kobo-3'"
                        :disable="!createVoiceEnabled || isCreateVoiceTranscribing"
                        :class="{ 'voice-btn--recording': isCreateVoiceRecording }"
                        @mousedown.prevent="startCreateVoiceCapture"
                        @mouseup.prevent="stopCreateVoiceCapture"
                        @mouseleave.prevent="stopCreateVoiceCapture"
                        @touchstart.prevent="startCreateVoiceCapture"
                        @touchend.prevent="stopCreateVoiceCapture"
                      >
                        <q-tooltip>
                          {{
                            isCreateVoiceTranscribing
                              ? $t('voice.transcribing')
                              : isCreateVoiceRecording
                                ? $t('voice.recording')
                                : $t('voice.holdToTalk')
                          }}
                        </q-tooltip>
                      </q-btn>
                    </div>
                  </template>
                </q-input>
                <SlashSuggestionsPopup
                  v-if="showSlashPopup && slashFlat.length > 0"
                  class="create-slash-popup"
                  :grouped-dropdown="slashGrouped"
                  :flat-dropdown="slashFlat"
                  :selected-index="slashIndex"
                  @select="onSlashSelect"
                />
              </div>
            </CreationAttachments>

            <q-select
              v-if="createTagOptions.length > 0"
              v-model="workspaceTags"
              :options="createTagOptions"
              dark
              dense
              outlined
              stack-label
              multiple
              use-chips
              :label="$t('createPage.tagsLabel')"
              :hint="$t('createPage.tagsHint')"
            />

            <div
              class="column q-gutter-y-sm"
            >
              <div class="text-caption text-weight-medium text-kobo-2">{{ $t('createPage.sources') }}</div>
              <div class="row q-gutter-sm">
                <q-btn
                  v-if="settingsStore.global.notionEnabled"
                  dense
                  outline
                  no-caps
                  icon="description"
                  :color="useNotion ? 'green-4' : 'kobo-2'"
                  :label="useNotion ? $t('createPage.notionEnabled') : $t('createPage.importNotion')"
                  :disable="useExistingWorktree"
                  @click="toggleNotion"
                />
                <q-btn
                  v-if="settingsStore.global.sentryEnabled"
                  dense
                  outline
                  no-caps
                  icon="bug_report"
                  :color="useSentry ? 'red-4' : 'kobo-2'"
                  :label="useSentry ? $t('createPage.sentryEnabled') : $t('createPage.importSentry')"
                  :disable="useExistingWorktree || groupActive"
                  @click="toggleSentry"
                />
                <q-btn
                  dense
                  outline
                  no-caps
                  icon="call_merge"
                  color="kobo-2"
                  :label="$t('createPage.importPr')"
                  :disable="useExistingWorktree || !projectPath.trim() || !canImportFromPr"
                  @click="showPrPicker = true"
                >
                  <q-tooltip v-if="!projectPath.trim()">{{ $t('createPage.importPrRequiresProject') }}</q-tooltip>
                  <q-tooltip v-else-if="!canImportFromPr">{{ $t('createPage.importPrNotSupported') }}</q-tooltip>
                </q-btn>
              </div>
            </div>

            <transition name="slide">
              <div v-if="useNotion" class="source-panel column q-gutter-y-sm q-pa-md rounded-borders">
                <q-input
                  ref="notionFieldRef"
                  v-model="notionUrl"
                  dark
                  outlined
                  dense
                  stack-label
                  :label="$t('createPage.importNotion')"
                  :placeholder="$t('createPage.notionPlaceholder')"
                  :error="Boolean(notionUrl.trim()) && !isValidNotionUrl"
                  :error-message="$t('createPage.notionValidation')"
                  :hint="isValidNotionUrl ? $t('createPage.notionAutoExtract') : undefined"
                >
                  <template #prepend>
                    <q-icon name="link" :color="isValidNotionUrl ? 'green-4' : 'kobo-3'" />
                  </template>
                </q-input>
                <div v-if="isValidNotionUrl && notionUrlHasPanelPeek">
                  <div class="text-body2 text-kobo-2 q-mb-sm">
                    <q-icon name="info" color="primary" class="q-mr-xs" />
                    {{ $t('createPage.notionPanelChoiceLabel') }}
                  </div>
                  <div class="responsive-fields responsive-fields--sm row q-col-gutter-x-sm">
                    <div class="col-12 col-sm-6">
                      <q-card
                        flat
                        bordered
                        class="peek-card full-height cursor-pointer"
                        :class="{ 'peek-card--active': notionPageChoice === 'panel' }"
                        @click="notionPageChoice = 'panel'"
                      >
                        <q-card-section class="row items-center no-wrap q-gutter-sm q-pa-sm">
                          <q-icon name="article" size="24px" class="peek-card-icon" />
                          <div class="col">
                            <div class="text-body2 text-weight-medium">{{ $t('createPage.notionPanelOption') }}</div>
                            <div class="text-caption text-kobo-3">{{ $t('createPage.notionPanelOptionDesc') }}</div>
                          </div>
                          <q-icon v-if="notionPageChoice === 'panel'" name="check_circle" color="primary" />
                        </q-card-section>
                      </q-card>
                    </div>
                    <div class="col-12 col-sm-6">
                      <q-card
                        flat
                        bordered
                        class="peek-card full-height cursor-pointer"
                        :class="{ 'peek-card--active': notionPageChoice === 'parent' }"
                        @click="notionPageChoice = 'parent'"
                      >
                        <q-card-section class="row items-center no-wrap q-gutter-sm q-pa-sm">
                          <q-icon name="folder_open" size="24px" class="peek-card-icon" />
                          <div class="col">
                            <div class="text-body2 text-weight-medium">{{ $t('createPage.notionParentOption') }}</div>
                            <div class="text-caption text-kobo-3">{{ $t('createPage.notionParentOptionDesc') }}</div>
                          </div>
                          <q-icon v-if="notionPageChoice === 'parent'" name="check_circle" color="primary" />
                        </q-card-section>
                      </q-card>
                    </div>
                  </div>
                </div>
                <template v-if="isValidNotionUrl">
                  <q-toggle
                    :model-value="groupActive"
                    dense
                    color="primary"
                    icon="account_tree"
                    :label="$t('ticketGroup.launch')"
                    :disable="submitting || useExistingWorktree || useSentry"
                    @update:model-value="launchGroup = $event"
                  />
                  <div class="text-caption text-kobo-3">{{ $t('ticketGroup.launchHint') }}</div>
                  <template v-if="groupActive">
                    <TicketGroupPicker v-model="groupTickets" :url="getEffectiveNotionUrl()" :disabled="submitting" />
                    <q-input
                      v-model="groupInstructions"
                      dark
                      dense
                      outlined
                      stack-label
                      type="textarea"
                      autogrow
                      :disable="submitting"
                      :label="$t('ticketGroup.instructions')"
                      :placeholder="$t('ticketGroup.instructionsPlaceholder')"
                      :hint="$t('ticketGroup.instructionsHint')"
                      class="create-textarea"
                      @keydown.ctrl.enter.prevent="handleCreate"
                      @keydown.meta.enter.prevent="handleCreate"
                    />
                    <q-toggle v-model="groupFromParentBranch" dense color="primary" icon="call_split" :label="$t('ticketGroup.fromParentBranch')" :disable="submitting" />
                    <div class="text-caption text-kobo-3">
                      {{ groupFromParentBranch ? $t('ticketGroup.fromParentBranchHint') : $t('ticketGroup.fromSourceBranchHint', { branch: branch || '...' }) }}
                    </div>
                    <q-toggle v-model="groupStartWorking" dense color="primary" icon="play_arrow" :label="$t('ticketGroup.startWorking')" :disable="submitting" />
                    <div class="text-caption text-kobo-3">
                      {{ groupStartWorking ? $t('ticketGroup.startWorkingHint') : $t('ticketGroup.waitHint') }}
                    </div>
                  </template>
                </template>
              </div>
            </transition>

            <transition name="slide">
              <div v-if="useSentry" class="source-panel q-pa-md rounded-borders">
                <q-input
                  ref="sentryFieldRef"
                  v-model="sentryUrl"
                  dark
                  outlined
                  dense
                  stack-label
                  :label="$t('createPage.importSentry')"
                  :placeholder="$t('createPage.sentryPlaceholder')"
                  :error="Boolean(sentryUrl.trim()) && !isValidSentryUrl"
                  :error-message="$t('createPage.sentryValidation')"
                  :hint="isValidSentryUrl ? $t('createPage.sentryAutoExtract') : undefined"
                >
                  <template #prepend>
                    <q-icon name="link" :color="isValidSentryUrl ? 'red-4' : 'kobo-3'" />
                  </template>
                </q-input>
              </div>
            </transition>

            <div v-if="showManualSections" class="responsive-fields row q-col-gutter-x-md">
              <div class="col-12 col-md-6">
                <q-expansion-item
                  dark
                  dense
                  expand-separator
                  icon="checklist"
                  :label="$t('createPage.tasks', { count: manualTasks.length })"
                  class="manual-expansion rounded-borders"
                >
                  <div class="q-pa-md column q-gutter-y-sm">
                    <q-input
                      v-model="newManualTask"
                      dark
                      dense
                      outlined
                      :placeholder="$t('createPage.addTask')"
                      @keydown.enter.prevent="addManualTask"
                    >
                      <template #append>
                        <q-btn
                          flat
                          dense
                          round
                          icon="add"
                          color="primary"
                          :disable="!newManualTask.trim()"
                          :aria-label="$t('tooltip.addTask')"
                          @click="addManualTask"
                        >
                          <q-tooltip>{{ $t('tooltip.addTask') }}</q-tooltip>
                        </q-btn>
                      </template>
                    </q-input>
                    <div v-if="manualTasks.length" class="row q-gutter-xs">
                      <q-chip
                        v-for="(task, idx) in manualTasks"
                        :key="`task-${idx}`"
                        dark
                        dense
                        removable
                        color="kobo-surface-2"
                        text-color="kobo-1"
                        @remove="removeManualTask(idx)"
                      >
                        {{ task }}
                      </q-chip>
                    </div>
                  </div>
                </q-expansion-item>
              </div>
              <div class="col-12 col-md-6">
                <q-expansion-item
                  dark
                  dense
                  expand-separator
                  icon="fact_check"
                  :label="$t('createPage.acceptanceCriteria', { count: manualCriteria.length })"
                  class="manual-expansion rounded-borders"
                >
                  <div class="q-pa-md column q-gutter-y-sm">
                    <q-input
                      v-model="newManualCriterion"
                      dark
                      dense
                      outlined
                      :placeholder="$t('createPage.addCriterion')"
                      @keydown.enter.prevent="addManualCriterion"
                    >
                      <template #append>
                        <q-btn
                          flat
                          dense
                          round
                          icon="add"
                          color="primary"
                          :disable="!newManualCriterion.trim()"
                          :aria-label="$t('tooltip.addCriterion')"
                          @click="addManualCriterion"
                        >
                          <q-tooltip>{{ $t('tooltip.addCriterion') }}</q-tooltip>
                        </q-btn>
                      </template>
                    </q-input>
                    <div v-if="manualCriteria.length" class="row q-gutter-xs">
                      <q-chip
                        v-for="(criterion, idx) in manualCriteria"
                        :key="`criterion-${idx}`"
                        dark
                        dense
                        removable
                        color="kobo-surface-2"
                        text-color="kobo-1"
                        @remove="removeManualCriterion(idx)"
                      >
                        {{ criterion }}
                      </q-chip>
                    </div>
                  </div>
                </q-expansion-item>
              </div>
            </div>
          </q-card-section>
        </q-card>

        <q-card flat bordered class="create-section-card" data-tour="create-project">
          <q-card-section class="row items-start no-wrap q-gutter-md">
            <q-icon name="account_tree" size="24px" class="text-kobo-3" />
            <div>
              <div class="text-subtitle1 text-weight-medium text-kobo-1">{{ $t('createPage.sectionGit') }}</div>
              <div class="text-body2 text-kobo-3">{{ $t('createPage.sectionGitHint') }}</div>
            </div>
          </q-card-section>

          <q-separator dark />

          <q-card-section class="column q-gutter-y-md">
            <div>
              <div class="text-caption text-weight-medium text-kobo-2 q-mb-sm">{{ $t('createPage.worktreeMode') }}</div>
              <q-btn-toggle
                :model-value="useExistingWorktree ? 'existing' : 'new'"
                dense
                spread
                no-caps
                unelevated
                toggle-color="primary"
                color="kobo-surface-2"
                text-color="kobo-2"
                :disable="prCheckoutLocked"
                :options="[
                  { label: $t('createPage.worktreeNew'), value: 'new', icon: 'add_box' },
                  { label: $t('createPage.worktreeExisting'), value: 'existing', icon: 'folder_open' },
                ]"
                @update:model-value="setWorktreeMode"
              />
              <div v-if="prCheckoutLocked" class="row items-center q-mt-xs q-gutter-x-xs">
                <div class="text-caption text-kobo-3">
                  <q-icon name="lock" size="14px" class="q-mr-xs" />
                  {{ $t('createPage.lockedToPr', { number: lockedPrNumber }) }}
                </div>
                <q-btn
                  flat
                  dense
                  no-caps
                  size="sm"
                  color="primary"
                  icon="lock_open"
                  :label="$t('createPage.unlockPrCheckout')"
                  @click="unlockPrCheckout"
                />
              </div>
            </div>

            <div class="responsive-fields row q-col-gutter-x-md">
              <div class="col-12 col-md-6">
                <q-select
                  ref="projectFieldRef"
                  v-model="projectPath"
                  :options="pathFilterOptions"
                  dark
                  dense
                  outlined
                  stack-label
                  :error="fieldError === 'projectPath'"
                  :error-message="fieldErrorMessage"
                  use-input
                  fill-input
                  hide-selected
                  input-debounce="0"
                  :label="$t('createPage.projectLabel')"
                  :placeholder="$t('createPage.projectPath')"
                  :behavior="settingsStore.projectPaths.length > 0 ? 'menu' : 'dialog'"
                  :option-label="(path: string) => settingsStore.getProjectByPath(path) ? projectNameForPath(path) : path"
                  :new-value-mode="settingsStore.getProjectByPath(projectPath) ? undefined : 'add'"
                  :disable="prCheckoutLocked"
                  @filter="filterProjectPaths"
                  @input-value="onProjectPathInput"
                >
                  <template #prepend><q-icon name="folder" /></template>
                  <template #option="{ opt, itemProps }">
                    <q-item v-bind="itemProps">
                      <q-item-section>
                        <q-item-label>{{ projectNameForPath(opt) }}</q-item-label>
                        <q-item-label caption>{{ opt }}</q-item-label>
                      </q-item-section>
                    </q-item>
                  </template>
                  <template #no-option>
                    <q-item><q-item-section class="text-kobo-3">{{ $t('createPage.enterPath') }}</q-item-section></q-item>
                  </template>
                </q-select>
              </div>
              <div class="col-12 col-md-6">
                <q-select
                  ref="branchFieldRef"
                  v-model="branch"
                  :options="branchFilterOptions"
                  dark
                  dense
                  outlined
                  stack-label
                  :error="fieldError === 'branch'"
                  :error-message="fieldErrorMessage"
                  use-input
                  input-debounce="0"
                  :label="$t('createPage.sourceBranch')"
                  :loading="loadingBranches"
                  :disable="!projectPath.trim() || loadingBranches || prCheckoutLocked"
                  @filter="filterBranches"
                >
                  <template #prepend><q-icon name="call_split" /></template>
                  <template #no-option>
                    <q-item>
                      <q-item-section class="text-kobo-3">
                        {{ projectPath.trim() ? $t('createPage.noBranches') : $t('createPage.enterPath') }}
                      </q-item-section>
                    </q-item>
                  </template>
                </q-select>
              </div>
            </div>

            <div v-if="!useExistingWorktree" class="responsive-fields row q-col-gutter-x-md">
              <div class="col-12 col-md-4">
                <q-select
                  v-model="branchType"
                  :options="branchTypeOptions"
                  dark
                  dense
                  outlined
                  stack-label
                  emit-value
                  map-options
                  :label="$t('createPage.branchType')"
                >
                  <template #prepend><q-icon name="account_tree" /></template>
                </q-select>
              </div>
              <div class="col-12 col-md-8">
                <q-field dark dense outlined stack-label readonly :label="$t('createPage.workingBranchPreview')">
                  <template #control>
                    <div class="self-center full-width no-outline text-kobo-2 ellipsis" tabindex="0">
                      {{ workingBranchPreview }}
                    </div>
                  </template>
                  <template #prepend><q-icon name="fork_right" /></template>
                </q-field>
              </div>
            </div>

            <q-field
              v-if="useExistingWorktree && prCheckoutLocked"
              dark
              dense
              outlined
              stack-label
              readonly
              :label="$t('createPage.worktreePickerLabel')"
            >
              <template #control>
                <div class="self-center full-width no-outline text-kobo-2 ellipsis" tabindex="0">
                  {{ selectedWorktreePath }}
                </div>
              </template>
              <template #prepend><q-icon name="folder_open" color="cyan-5" /></template>
            </q-field>
            <q-select
              v-else-if="useExistingWorktree"
              v-model="selectedWorktreePath"
              :options="orphanWorktrees"
              dark
              dense
              outlined
              stack-label
              option-label="branch"
              option-value="path"
              emit-value
              map-options
              use-input
              :label="$t('createPage.worktreePickerLabel')"
              :loading="loadingOrphanWorktrees"
              :disable="!projectPath.trim() || loadingOrphanWorktrees"
            >
              <template #prepend><q-icon name="folder_open" color="cyan-5" /></template>
              <template #option="scope">
                <q-item v-bind="scope.itemProps">
                  <q-item-section>
                    <q-item-label>{{ scope.opt.branch }}</q-item-label>
                    <q-item-label caption>{{ scope.opt.path }}</q-item-label>
                  </q-item-section>
                </q-item>
              </template>
              <template #no-option>
                <q-item>
                  <q-item-section class="text-kobo-3">
                    {{ projectPath.trim() ? $t('createPage.noOrphanWorktrees') : $t('createPage.enterPath') }}
                  </q-item-section>
                </q-item>
              </template>
            </q-select>
          </q-card-section>
        </q-card>

        <q-card flat bordered class="create-section-card" data-tour="create-engine">
          <q-card-section class="row items-start no-wrap q-gutter-md">
            <q-icon name="smart_toy" size="24px" class="text-kobo-3" />
            <div class="col">
              <div class="text-subtitle1 text-weight-medium text-kobo-1">{{ $t('createPage.sectionAgent') }}</div>
              <div class="text-body2 text-kobo-3">{{ $t('createPage.sectionAgentHint') }}</div>
            </div>
            <q-toggle
              :model-value="effectiveAutoLoop"
              :disable="groupWaits"
              data-tour="create-autoloop"
              dense
              color="amber-6"
              icon="autorenew"
              :label="$t('autoLoop.toggle')"
              left-label
              @update:model-value="toggleAutoLoop"
            />
          </q-card-section>

          <q-separator dark />

          <q-expansion-item
            dark
            dense
            expand-separator
            icon="tune"
            :label="$t('createPage.configureAgent')"
            toggle-aria-label=""
            header-class="agent-config-header"
          >
            <template #header>
              <q-item-section avatar><q-icon name="tune" color="primary" /></q-item-section>
              <q-item-section>
                <q-item-label>{{ $t('createPage.configureAgent') }}</q-item-label>
                <q-item-label caption class="agent-summary row q-gutter-x-xs q-mt-xs">
                  <q-chip dense color="kobo-surface-2" text-color="kobo-1" icon="hub">
                    {{ selectedEngine?.displayName ?? selectedEngineId }}
                  </q-chip>
                  <q-chip dense color="kobo-surface-2" text-color="kobo-1">
                    {{ modelOptions.find((item) => item.value === model)?.label ?? model }}
                  </q-chip>
                  <q-chip dense color="kobo-surface-2" text-color="kobo-1" icon="psychology">
                    {{ reasoningOptions.find((item) => item.value === reasoningEffort)?.label ?? reasoningEffort }}
                  </q-chip>
                  <q-chip v-if="permissionModeSupported" dense color="kobo-surface-2" text-color="kobo-1" :icon="agentPermissionModeIcon">
                    {{
                      agentPermissionModeOptions.find((item) => item.value === resolvedOverrides.agentPermissionMode)
                        ?.label ?? resolvedOverrides.agentPermissionMode
                    }}
                  </q-chip>
                </q-item-label>
              </q-item-section>
            </template>

            <q-card-section class="responsive-fields row q-col-gutter-x-md q-pt-md">
              <div v-if="selectedEngineId === 'mistral-vibe'" class="col-12 text-caption text-kobo-3">{{ $t('engine.mistralNativeHint') }}<div role="status">{{ nativeOptions.message }} <q-btn v-if="nativeOptions.message && !nativeOptions.loading" flat dense size="sm" :label="$t('common.retry')" @click="nativeOptions.refresh" /></div></div>
              <div v-if="engineSelectOptions.length > 0" class="col-12 col-sm-6">
                <q-select
                  v-model="selectedEngineId"
                  :options="engineSelectOptions"
                  dark
                  dense
                  outlined
                  stack-label
                  emit-value
                  map-options
                  option-value="value"
                  option-label="label"
                  :label="$t('engine.select')"
                />
              </div>
              <div class="col-12 col-sm-6">
                <q-select
                  v-model="model"
                  :options="modelOptions"
                  :loading="nativeOptions.loading"
                  dark
                  dense
                  outlined
                  stack-label
                  emit-value
                  map-options
                  option-value="value"
                  option-label="label"
                  :label="$t('engine.model')"
                >
                  <template #option="{ opt, itemProps }">
                    <q-item v-bind="itemProps">
                      <q-item-section>
                        <q-item-label>{{ opt.label }}</q-item-label>
                        <q-item-label caption>{{ opt.description }}</q-item-label>
                      </q-item-section>
                    </q-item>
                  </template>
                </q-select>
              </div>
              <div class="col-12 col-sm-6">
                <q-select
                  v-model="reasoningEffort"
                  :options="reasoningOptions"
                  :loading="nativeOptions.loading"
                  dark
                  dense
                  outlined
                  stack-label
                  emit-value
                  map-options
                  option-value="value"
                  option-label="label"
                  :label="$t('engine.effort')"
                >
                  <template #option="{ opt, itemProps }">
                    <q-item v-bind="itemProps">
                      <q-item-section>
                        <q-item-label>{{ opt.label }}</q-item-label>
                        <q-item-label caption>{{ opt.description }}</q-item-label>
                      </q-item-section>
                    </q-item>
                  </template>
                </q-select>
              </div>
              <div class="col-12 col-sm-6">
                <q-select
                  :model-value="permissionModeSupported ? resolvedOverrides.agentPermissionMode : null"
                  :display-value="permissionModeSupported ? $t(`agentPermissionMode.${resolvedOverrides.agentPermissionMode}`) : undefined"
                  :options="agentPermissionModeOptions"
                  dark
                  dense
                  outlined
                  stack-label
                  emit-value
                  map-options
                  option-value="value"
                  option-label="label"
                  :option-disable="isOptionDisabled"
                  :label="$t('agentPermissionMode.label')"
                  :hint="!permissionModeSupported ? $t('createPage.chooseNativePermissionMode') : effectiveAutoLoop ? $t('workflow.planExecution') : undefined"
                  :rules="[() => permissionModeSupported || $t('createPage.chooseNativePermissionMode')]"
                  @update:model-value="(val) => (agentPermissionMode = val as AgentPermissionMode)"
                />
              </div>

              <div class="col-12"><WorkflowPolicyEditor v-model="workflowPolicy" inherit /></div>
            </q-card-section>
          </q-expansion-item>

          <transition name="slide">
            <q-card-section v-if="effectiveAutoLoop" class="auto-loop-panel column">
              <div class="text-subtitle2 text-amber-3">{{ $t('autoLoop.startInMode') }}</div>
              <q-btn-toggle
                v-model="autoLoopSessionMode"
                dense
                size="sm"
                spread
                no-caps
                unelevated
                class="auto-loop-session-toggle"
                toggle-color="primary"
                color="kobo-surface-2"
                text-color="kobo-2"
                :options="[
                  { label: $t('autoLoop.sessionMode.perTask'), value: 'per_task', icon: 'restart_alt' },
                  { label: $t('autoLoop.sessionMode.continuous'), value: 'continuous', icon: 'link' },
                ]"
              />
              <div class="responsive-fields row q-col-gutter-x-md" data-tour="create-brainstorm">
                <div class="col-12 col-sm-6">
                  <q-select
                    v-model="brainstormModel"
                    :options="brainstormModelOptions"
                    :loading="nativeBrainstormOptions.loading"
                    dark
                    dense
                    outlined
                    stack-label
                    emit-value
                    map-options
                    option-value="value"
                    option-label="label"
                    :label="$t('autoLoop.brainstormModelPrefix')"
                  />
                </div>
                <div class="col-12 col-sm-6">
                  <q-select
                    v-model="brainstormReasoningEffort"
                    :options="brainstormReasoningOptions"
                    :loading="nativeBrainstormOptions.loading"
                    dark
                    dense
                    outlined
                    stack-label
                    emit-value
                    map-options
                    option-value="value"
                    option-label="label"
                    :label="$t('autoLoop.brainstormReasoningPrefix')"
                  />
                </div>
              </div>
              <div v-if="selectedEngineId === 'mistral-vibe'" role="status" class="text-caption text-kobo-3">{{ nativeBrainstormOptions.message }}</div>
              <AutoLoopFinalReviewSettings
                data-tour="create-final-review"
                :project-path="projectPath"
                v-model="autoLoopFinalReview"
                :workspace="{ id: 'create', engine: selectedEngineId, model, reasoningEffort, agentPermissionMode }"
                :disabled="submitting"
              />
            </q-card-section>
          </transition>
        </q-card>

        <q-expansion-item
          dark
          dense
          expand-separator
          icon="settings"
          :label="$t('createPage.advancedOptions')"
          class="advanced-options rounded-borders"
        >
          <q-card-section>
            <q-toggle
              v-model="skipSetupScript"
              dense
              color="orange-5"
              icon="play_disabled"
              :label="$t('createPage.skipSetupScript')"
              :disable="useExistingWorktree && !prCheckoutLocked"
            />
          </q-card-section>
        </q-expansion-item>

        <q-card flat bordered class="create-actions-card">
          <q-card-section class="row items-center justify-between q-gutter-md">
            <div class="text-caption text-kobo-3">
              {{ useNotion ? $t('createPage.notionExtractHint') : $t('createPage.keyboardHint') }}
            </div>
            <div class="row q-gutter-sm create-actions">
              <q-btn flat dense no-caps color="kobo-2" :label="$t('common.cancel')" @click="router.back()" />
              <q-btn
                unelevated
                dense
                no-caps
                color="primary"
                icon-right="arrow_forward"
                :label="groupActive && groupTickets.length ? $t('ticketGroup.submit', { count: groupTickets.length + 1 }) : $t('createPage.createWorkspace')"
                :loading="submitting"
                :disable="submitting || creatingSprint || !permissionModeSupported || (useExistingWorktree && !selectedWorktreePath)"
                @click="handleCreate"
              />
            </div>
          </q-card-section>

          <q-card-section v-if="submitting && creationStepLabel" class="create-page__progress text-caption q-pt-none">
            <q-spinner-dots size="18px" />
            <span class="create-page__progress-step">{{ creationStepLabel }}</span>
            <span v-if="creationStepCounter" class="create-page__progress-counter">{{ creationStepCounter }}</span>
          </q-card-section>
        </q-card>
      </div>
    </div>

    <PrPickerDialog v-model="showPrPicker" :project-path="projectPath" @select="onPrSelected" />
    <PrCheckoutStepper
      v-if="selectedPr"
      v-model="showPrCheckoutStepper"
      :project-path="projectPath"
      :pr="selectedPr"
      @resolved="onPrResolved"
      @open-workspace="onPrOpenWorkspace"
    />
  </q-page>
</template>

<script setup lang="ts">
import type { QInput } from 'quasar'
import { useQuasar } from 'quasar'
import AutoLoopFinalReviewSettings from 'src/components/AutoLoopFinalReviewSettings.vue'
import CreationAttachments from 'src/components/CreationAttachments.vue'
import DrawerToggleButton from 'src/components/DrawerToggleButton.vue'
import PrCheckoutStepper from 'src/components/PrCheckoutStepper.vue'
import PrPickerDialog, { type PullRequestSummary } from 'src/components/PrPickerDialog.vue'
import SlashSuggestionsPopup from 'src/components/SlashSuggestionsPopup.vue'
import TicketGroupPicker from 'src/components/TicketGroupPicker.vue'
import TourReplayButton from 'src/components/TourReplayButton.vue'
import WorkflowPolicyEditor from 'src/components/WorkflowPolicyEditor.vue'
import { useMistralOptions } from 'src/composables/use-mistral-options'
import { type SlashDropdownItem, useSlashAutocomplete } from 'src/composables/use-slash-autocomplete'
import { useTours } from 'src/composables/use-tours'
import { effortOptionsForModel } from 'src/constants/efforts'
import { supportsSkills } from 'src/constants/engineFeatures'
import { MODEL_OPTION_DEFS, MODEL_OPTION_DEFS_BY_ENGINE } from 'src/constants/models'
import { PERMISSION_MODES_BY_ENGINE } from 'src/constants/permissionModes'
import { useSettingsStore } from 'src/stores/settings'
import { ALL_SPRINTS, NO_SPRINT, useSprintStore, watchSprintDialog } from 'src/stores/sprints'
import { useTemplatesStore } from 'src/stores/templates'
import { useWebSocketStore } from 'src/stores/websocket'
import { useWorkspaceStore, type Workspace } from 'src/stores/workspace'
import { useWorkspaceTemplatesStore } from 'src/stores/workspace-templates'
import { ApiError, apiFetchResponse, apiFetchStatus, apiResponseError } from 'src/utils/api'
import { resolveCreateOverrides } from 'src/utils/create-overrides'
import { loadCreatePagePrefs, saveCreatePagePrefs } from 'src/utils/create-page-prefs'
import { CreationConnectionLostError } from 'src/utils/creation-outcome'
import { buildTemplateVars, expandTemplate } from 'src/utils/expand-template'
import { createLatestRequest } from 'src/utils/latest-request'
import { playNotificationSound } from 'src/utils/notifications'
import { prefillFromPr } from 'src/utils/pr-prefill'
import { projectNameForPath } from 'src/utils/project-color'
import { navigateToWorkspaceTarget } from 'src/utils/sprint-navigation'
import { registerUnsavedScope, unregisterUnsavedScope } from 'src/utils/unsaved-guard'
import { applyPreset, capturePreset, type PresetFormState, type WorkspacePreset } from 'src/utils/workspace-preset'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import type { AutoLoopReviewConfiguration } from '../../../shared/auto-loop-review'
import { findTicketLoop, type GroupTicketInput, ticketLabel } from '../../../shared/ticket-group'
import { WORKFLOW_ACTIONS, type WorkflowPolicy } from '../../../shared/workflow-policy'

/**
 * QSelect `:option-disable` predicate. Kept in the script (not inline in the
 * template) because vue-tsc/Volar can't parse an inline object-type annotation
 * on an arrow function inside a template attribute — it errored at the `{` of
 * the type literal.
 */
function isOptionDisabled(opt: { disabled?: boolean }): boolean {
  return opt.disabled === true
}

interface EngineDto {
  id: string
  displayName: string
  capabilities: {
    models: Array<{ id: string; label: string }>
    effortLevels?: Array<{ id: string; label: string }>
    permissionModes: Array<'plan' | 'bypass' | 'strict' | 'interactive'>
    supportsResume: boolean
    supportsMcp: boolean
    supportsSkills: boolean
  }
}

const router = useRouter()
const route = useRoute()
const $q = useQuasar()
const store = useWorkspaceStore()
const settingsStore = useSettingsStore()
const { t, te } = useI18n()
const { scheduleAutoRun } = useTours()

const pathFilterOptions = ref<string[]>([])

// Form fields
const workspaceName = ref('')
const description = ref('')
const workspaceTags = ref<string[]>([])
const creationAttachments = ref<File[]>([])
const descriptionRef = ref<QInput | null>(null)
// Tracks the last project task-prompt auto-injected into `description`. Used to
// tell an untouched injected prompt (safe to replace) from user-typed content.
const injectedProjectPrompt = ref('')
const isCreateVoiceRecording = ref(false)
const isCreateVoiceTranscribing = ref(false)
const createVoiceRecorderRef = ref<MediaRecorder | null>(null)
const createVoiceStreamRef = ref<MediaStream | null>(null)
const createVoiceChunksRef = ref<BlobPart[]>([])
const createVoiceTimeoutRef = ref<ReturnType<typeof setTimeout> | null>(null)
const CREATE_VOICE_MAX_MS = 60_000
const notionUrl = ref('')
const useNotion = ref(false)
const model = ref('auto')
// Model used only for the initial brainstorming session when auto-loop is
// on. Mirrors `model` at the moment auto-loop is switched on (see
// toggleAutoLoop below); untouched afterwards unless the user picks a
// different value in its own select.
const brainstormModel = ref('auto')
const brainstormReasoningEffort = ref('auto')
const autoLoop = ref(false)
const reasoningEffort = ref('auto')
const reasoningEffortByModel = ref<Record<string, string>>({})
const projectPath = ref('')
const branch = ref<string | null>(null)
const branchType = ref('feature')
const skipSetupScript = ref(false)
const createVoiceEnabled = computed(() => settingsStore.global.voiceEnabled)
const createTagOptions = computed(() => settingsStore.global.tags ?? [])

// Engine selector state — engine list is loaded from `/api/engines` on mount.
const engines = ref<EngineDto[]>([])
const selectedEngineId = ref<string>(
  typeof route.query.engine === 'string' && Object.hasOwn(PERMISSION_MODES_BY_ENGINE, route.query.engine)
    ? route.query.engine
    : 'claude-code',
)
const selectedEngine = computed<EngineDto | undefined>(() => engines.value.find((e) => e.id === selectedEngineId.value))
const workflowPolicy = ref<Partial<WorkflowPolicy>>({})
const engineSelectOptions = computed(() => engines.value.map((e) => ({ value: e.id, label: e.displayName })))
// Branch prefix options are user-managed in global settings (stored without
// the trailing `/`). The select emits the bare prefix; `/` is added at display
// time and when composing the working branch (`<prefix>/<slug>`).
const branchTypeOptions = computed(() => settingsStore.global.branchPrefixes.map((p) => ({ label: `${p}/`, value: p })))

type AgentPermissionMode = 'plan' | 'bypass' | 'strict' | 'interactive'

const ALL_AGENT_PERMISSION_MODES: AgentPermissionMode[] = ['plan', 'bypass', 'strict', 'interactive']

/**
 * Derive the default unified permission mode for a workspace being created.
 *
 * Cascade:
 *   1. Per-project `agentPermissionMode` setting (if defined for this path).
 *   2. Global per-engine `defaultPermissionModeByEngine[engineId]` setting.
 *   3. Legacy fallback: `dangerouslySkipPermissions` → 'bypass' / 'interactive'.
 *   4. Hard fallback: 'bypass'.
 *
 * The engine id is needed because Codex doesn't honour `'interactive'` — the
 * per-engine map ensures the picked value is compatible with the selected
 * engine.
 */
function deriveDefaultAgentPermissionMode(projectPath: string, engineId: string): AgentPermissionMode {
  const project = projectPath ? settingsStore.getProjectByPath(projectPath) : undefined
  const projectMode = (project as { agentPermissionMode?: unknown } | null)?.agentPermissionMode
  if (typeof projectMode === 'string' && (ALL_AGENT_PERMISSION_MODES as string[]).includes(projectMode)) {
    return projectMode as AgentPermissionMode
  }
  const global = settingsStore.global.defaultPermissionModeByEngine?.[engineId]
  if (typeof global === 'string' && (ALL_AGENT_PERMISSION_MODES as string[]).includes(global)) {
    return global as AgentPermissionMode
  }
  if (engineId === 'mistral-vibe') return 'interactive'
  // Legacy fallback for installs that only ever saw the boolean toggle.
  const skip =
    (project as { dangerouslySkipPermissions?: boolean } | null)?.dangerouslySkipPermissions ??
    settingsStore.global.dangerouslySkipPermissions ??
    true
  // Honour engine compatibility: Codex cannot use 'interactive' even on the
  // legacy path, so the false branch picks 'plan' (the safest restrictive mode)
  // when the engine doesn't support 'interactive'.
  if (skip) return 'bypass'
  return engineId === 'codex' ? 'plan' : 'interactive'
}

const agentPermissionMode = ref<AgentPermissionMode>(deriveDefaultAgentPermissionMode('', selectedEngineId.value))
const permissionModeSupported = computed(() =>
  (PERMISSION_MODES_BY_ENGINE[selectedEngineId.value] ?? ALL_AGENT_PERMISSION_MODES).includes(
    agentPermissionMode.value,
  ),
)

const agentPermissionModeIcon = computed<string>(() => {
  switch (resolvedOverrides.value.agentPermissionMode) {
    case 'plan':
      return 'visibility'
    case 'bypass':
      return 'flash_on'
    case 'strict':
      return 'lock'
    case 'interactive':
      return 'security'
  }
})

// Plan remains selectable for grooming; execution pauses until the user chooses an execution mode.
// Driven by the local per-engine constant to avoid a flicker before
// `/api/engines` returns; the backend capabilities still validate at POST time.
const agentPermissionModeOptions = computed(() => {
  const supported = PERMISSION_MODES_BY_ENGINE[selectedEngineId.value] ?? ALL_AGENT_PERMISSION_MODES
  return supported.map((value) => ({
    value,
    label: t(`agentPermissionMode.${value}`),
    disabled: false,
  }))
})

// State
const branches = ref<string[]>([])
const branchFilterOptions = ref<string[]>([])
const loadingBranches = ref(false)
const submitting = ref(false)
let editedWhileSubmitting = false
let permissionEditedWhileSubmitting = false
let disposed = false
const creationId = ref<string | null>(null)

/** Human label for the step the server is currently on. Empty when idle. */
const creationStepLabel = computed(() => {
  const progress = store.creationProgress
  if (!progress || progress.creationId !== creationId.value) return ''
  const key = `createPage.progress.${progress.step}`
  // Steps are server-defined and may grow over time (or briefly be a step
  // name this build doesn't know yet, right after an upgrade). Fall back to
  // the raw step id rather than showing nothing or throwing.
  return te(key) ? t(key) : progress.step
})

const creationStepCounter = computed(() => {
  const progress = store.creationProgress
  if (!progress || progress.creationId !== creationId.value || progress.index < 0) return ''
  return t('createPage.progress.step', { index: progress.index + 1, total: progress.total })
})

function filterBranches(val: string, update: (fn: () => void) => void) {
  update(() => {
    branchFilterOptions.value = val
      ? branches.value.filter((b) => b.toLowerCase().includes(val.toLowerCase()))
      : branches.value
  })
}

// Slash autocomplete on the description textarea — same UX as ChatInput.
// Kōbō built-in commands are excluded because there's no workspace yet
// (e.g. `/kobo-prep-autoloop` makes no sense before the workspace exists).
const templatesStore = useTemplatesStore()
function getDescriptionEl(): HTMLTextAreaElement | null {
  return (descriptionRef.value?.nativeEl as HTMLTextAreaElement | undefined) ?? null
}
const {
  showSkills: showSlashPopup,
  selectedSkillIndex: slashIndex,
  groupedDropdown: slashGrouped,
  flatDropdown: slashFlat,
  fetchSkills: fetchSlashSkills,
  detectSlashFragment: detectSlash,
  replaceFragmentWith: replaceSlash,
  closeDropdown: closeSlash,
} = useSlashAutocomplete(description, getDescriptionEl, {
  excludeKoboCommands: true,
  supportsSkills: () => supportsSkills(selectedEngineId.value),
})

void fetchSlashSkills()

// Re-evaluate the dropdown after every textarea change.
watch(description, async () => {
  await nextTick()
  await detectSlash()
})

function onSlashSelect(item: SlashDropdownItem) {
  if (item.type === 'template') {
    const tpl = templatesStore.templates.find((t) => t.slug === item.name)
    if (!tpl) return
    // No workspace context yet — variables resolve to placeholders / empty.
    const expanded = expandTemplate(
      tpl.content,
      buildTemplateVars({ workspace: null, gitStats: null, sessionName: null }),
    )
    replaceSlash(expanded)
    closeSlash()
    return
  }
  // Skills (Claude or Kōbō): just complete the fragment with `/<name> `.
  replaceSlash(`/${item.name} `)
  closeSlash()
}

function onDescriptionKeydown(event: KeyboardEvent) {
  if (!showSlashPopup.value || slashFlat.value.length === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    slashIndex.value = (slashIndex.value + 1) % slashFlat.value.length
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    slashIndex.value = (slashIndex.value - 1 + slashFlat.value.length) % slashFlat.value.length
  } else if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault()
    onSlashSelect(slashFlat.value[slashIndex.value])
  } else if (event.key === 'Escape') {
    event.preventDefault()
    closeSlash()
  }
}

let createVoiceStartPending = false

async function startCreateVoiceCapture() {
  if (
    !createVoiceEnabled.value ||
    isCreateVoiceRecording.value ||
    isCreateVoiceTranscribing.value ||
    createVoiceStartPending
  )
    return
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    $q.notify({ type: 'warning', message: t('voice.notSupported'), position: 'top', timeout: 4000 })
    return
  }
  try {
    createVoiceStartPending = true
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    // Released (or unmounted) while the permission prompt was open, or the page
    // is hidden so the release can no longer be observed: do not record.
    if (!createVoiceStartPending || document.visibilityState !== 'visible') {
      createVoiceStartPending = false
      for (const track of stream.getTracks()) track.stop()
      return
    }
    createVoiceStartPending = false
    createVoiceStreamRef.value = stream
    createVoiceChunksRef.value = []
    const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) createVoiceChunksRef.value.push(event.data)
    }
    recorder.start()
    createVoiceRecorderRef.value = recorder
    isCreateVoiceRecording.value = true
    createVoiceTimeoutRef.value = setTimeout(() => {
      void stopCreateVoiceCapture()
      $q.notify({ type: 'info', message: t('voice.maxDurationReached'), position: 'top', timeout: 3500 })
    }, CREATE_VOICE_MAX_MS)
  } catch {
    createVoiceStartPending = false
    $q.notify({ type: 'negative', message: t('voice.errorMicPermission'), position: 'top', timeout: 0 })
  }
}

async function stopCreateVoiceCapture() {
  createVoiceStartPending = false
  if (!isCreateVoiceRecording.value) return
  const recorder = createVoiceRecorderRef.value
  if (!recorder) return
  isCreateVoiceRecording.value = false
  isCreateVoiceTranscribing.value = true
  if (createVoiceTimeoutRef.value) {
    clearTimeout(createVoiceTimeoutRef.value)
    createVoiceTimeoutRef.value = null
  }
  const blob = await new Promise<Blob>((resolve) => {
    recorder.onstop = () => resolve(new Blob(createVoiceChunksRef.value, { type: 'audio/webm' }))
    recorder.stop()
  })
  try {
    if (blob.size === 0) throw new Error('MIC_AUDIO_INVALID')
    const fd = new FormData()
    fd.append('audio', blob, 'voice.webm')
    fd.append('language', settingsStore.global.voiceLanguage || 'auto')
    const res = await apiFetchResponse('/api/voice/transcribe', { method: 'POST', body: fd })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(String(body.code ?? body.error ?? `HTTP_${res.status}`))
    }
    const data = (await res.json()) as { text: string }
    if (data.text?.trim())
      description.value = description.value ? `${description.value.trimEnd()} ${data.text.trim()}` : data.text.trim()
  } catch (err) {
    const code = err instanceof Error ? err.message : 'TRANSCRIPTION_FAILED'
    const map: Record<string, string> = {
      VOICE_DISABLED: 'voice.errorDisabled',
      MODEL_NOT_CONFIGURED: 'voice.errorModelMissing',
      MODEL_NOT_INSTALLED: 'voice.errorModelNotInstalled',
      VOICE_RUNTIME_MISSING: 'voice.errorRuntimeMissing',
      MIC_AUDIO_INVALID: 'voice.errorAudioInvalid',
      LANGUAGE_INVALID: 'voice.errorLanguageInvalid',
      TRANSCRIPTION_TIMEOUT: 'voice.errorTranscription',
    }
    $q.notify({ type: 'negative', message: t(map[code] ?? 'voice.errorTranscription'), position: 'top', timeout: 0 })
  } finally {
    createVoiceRecorderRef.value = null
    createVoiceChunksRef.value = []
    createVoiceStreamRef.value?.getTracks().forEach((t) => {
      t.stop()
    })
    createVoiceStreamRef.value = null
    isCreateVoiceTranscribing.value = false
  }
}

function shouldHandleCreatePtt(event: KeyboardEvent): boolean {
  if (!createVoiceEnabled.value) return false
  const key = settingsStore.global.voicePttKey
  if (key === 'ctrl+space') return event.ctrlKey && event.code === 'Space'
  return event.key === 'Alt'
}

function onCreateWindowKeyDown(event: KeyboardEvent) {
  if (!shouldHandleCreatePtt(event) || event.repeat) return
  event.preventDefault()
  void startCreateVoiceCapture()
}

function onCreateWindowKeyUp(event: KeyboardEvent) {
  if (!shouldHandleCreatePtt(event)) return
  event.preventDefault()
  void stopCreateVoiceCapture()
}

// The browser's permission prompt blurs the window: only a real recording is
// stopped here, a start still waiting for the microphone is left alone.
function onCreateWindowBlur() {
  if (isCreateVoiceRecording.value) void stopCreateVoiceCapture()
}

function onCreateVisibilityChange() {
  if (document.visibilityState !== 'visible' && isCreateVoiceRecording.value) {
    void stopCreateVoiceCapture()
  }
}

// Static catalogues for Claude/Codex; Vibe reads its contextual native options.
const nativeOptions = useMistralOptions(() => ({
  engine: selectedEngineId.value,
  projectPath: projectPath.value,
  model: model.value,
  reasoningEffort: reasoningEffort.value,
  agentPermissionMode: agentPermissionMode.value,
}))
const nativeBrainstormOptions = useMistralOptions(() => ({
  engine: selectedEngineId.value,
  projectPath: projectPath.value,
  model: brainstormModel.value,
  reasoningEffort: brainstormReasoningEffort.value,
  agentPermissionMode: agentPermissionMode.value,
  enabled: autoLoop.value,
}))
const brainstormModelOptions = computed(() =>
  selectedEngineId.value === 'mistral-vibe' ? nativeBrainstormOptions.models : modelOptions.value,
)
const brainstormReasoningOptions = computed(() =>
  selectedEngineId.value === 'mistral-vibe'
    ? nativeBrainstormOptions.efforts
    : staticReasoningOptions(brainstormModel.value),
)

const modelOptions = computed(() => {
  if (selectedEngineId.value === 'mistral-vibe') return nativeOptions.models
  const defs = MODEL_OPTION_DEFS_BY_ENGINE[selectedEngineId.value] ?? MODEL_OPTION_DEFS
  return defs.map((option) => ({
    label: t(option.i18nLabelKey),
    value: option.value,
    description: t(option.i18nDescriptionKey),
  }))
})

/**
 * Clamp model / brainstorm model / permission mode / effort to the selected
 * engine's catalogue. On an engine switch (`preferGlobalDefault`) the model
 * jumps to the engine's global default when one is configured; when applying
 * a preset, a model that is still in the catalogue is kept and only an
 * unknown one (e.g. an id that has since left the catalogue) falls back.
 */
function normaliseForEngine(preferGlobalDefault = false): void {
  if (selectedEngineId.value === 'mistral-vibe') {
    if (preferGlobalDefault) {
      model.value = settingsStore.global.defaultModelByEngine?.['mistral-vibe'] ?? 'auto'
      brainstormModel.value = 'auto'
      reasoningEffort.value = 'auto'
      brainstormReasoningEffort.value = 'auto'
    }
    return
  }
  const validIds = modelOptions.value.map((m) => m.value)
  if (validIds.length > 0) {
    const globalDefault = settingsStore.global.defaultModelByEngine?.[selectedEngineId.value]
    const globalDefaultValid = typeof globalDefault === 'string' && validIds.includes(globalDefault)
    if (globalDefaultValid && (preferGlobalDefault || !validIds.includes(model.value))) {
      model.value = globalDefault
    } else if (!validIds.includes(model.value)) {
      model.value = validIds.includes('auto') ? 'auto' : (validIds[0] ?? 'auto')
    }
  }
  if (validIds.length > 0 && !validIds.includes(brainstormModel.value)) {
    brainstormModel.value = validIds.includes('auto') ? 'auto' : (validIds[0] ?? 'auto')
  }
  const supportedModes = PERMISSION_MODES_BY_ENGINE[selectedEngineId.value] ?? []
  // An unsupported Plan remains restrictive until the user explicitly chooses an execution mode.
  if (
    supportedModes.length > 0 &&
    !supportedModes.includes(agentPermissionMode.value) &&
    agentPermissionMode.value !== 'plan'
  ) {
    agentPermissionMode.value = deriveDefaultAgentPermissionMode(projectPath.value, selectedEngineId.value)
  }
  // Reasoning effort: drop a value that isn't supported by the new engine
  // (e.g. 'max' under Codex, or 'minimal' under Claude). Falls back to 'auto'.
  const supportedEfforts = effortOptionsForModel(selectedEngineId.value, model.value).map((e) => e.value)
  if (supportedEfforts.length > 0 && !supportedEfforts.includes(reasoningEffort.value)) {
    reasoningEffort.value = supportedEfforts.includes('auto') ? 'auto' : (supportedEfforts[0] ?? 'auto')
  }
}

watch(selectedEngineId, () => {
  normaliseForEngine(true)
})

function formatReasoningLabel(label: string): string {
  const separatorIndex = label.indexOf(':')
  if (separatorIndex >= 0) return label.slice(separatorIndex + 1).trim()
  return label
}

// Reasoning effort options — driven by the per-engine catalogue in
// `src/constants/efforts.ts` (mirror of backend `capabilities.effortLevels`).
// Using local constants avoids a render flicker while `/api/engines` is in
// flight. Labels/descriptions stay engine-agnostic via the shared i18n keys
// `reasoning.<id>` / `reasoning.<id>Description`.
function staticReasoningOptions(modelId: string) {
  const defs = effortOptionsForModel(selectedEngineId.value, modelId)
  return defs.map((d) => ({
    value: d.value,
    label: formatReasoningLabel(t(d.i18nLabelKey)),
    description: t(d.i18nDescriptionKey),
  }))
}
const reasoningOptions = computed(() =>
  selectedEngineId.value === 'mistral-vibe' ? nativeOptions.efforts : staticReasoningOptions(model.value),
)

watch([reasoningOptions, reasoningEffort], () => {
  if (
    selectedEngineId.value === 'codex' &&
    !reasoningOptions.value.some((entry) => entry.value === reasoningEffort.value)
  )
    reasoningEffort.value = 'auto'
})
watch([brainstormReasoningOptions, brainstormReasoningEffort], () => {
  if (
    selectedEngineId.value === 'codex' &&
    !brainstormReasoningOptions.value.some((entry) => entry.value === brainstormReasoningEffort.value)
  )
    brainstormReasoningEffort.value = 'auto'
})

watch(model, (selectedModel) => {
  const savedEffort = reasoningEffortByModel.value[selectedModel]
  if (
    savedEffort &&
    (selectedEngineId.value === 'mistral-vibe' || reasoningOptions.value.some((option) => option.value === savedEffort))
  ) {
    reasoningEffort.value = savedEffort
  }
})

watch(reasoningEffort, (effort) => {
  reasoningEffortByModel.value = { ...reasoningEffortByModel.value, [model.value]: effort }
  saveCreatePagePrefs({ ...loadCreatePagePrefs(), reasoningEffortByModel: reasoningEffortByModel.value })
})

// Validate Notion URL
// Notion has two URL flavours in the wild — keep both:
//   - legacy  https://www.notion.so/...
//   - new     https://app.notion.com/p/<workspace>/<title>-<32hex>
// Backend `parseNotionUrl` already handles both shapes (it just looks for the
// trailing 32-hex chunk), so we only need to widen the client-side prefix check.
const isValidNotionUrl = computed(() => {
  const u = notionUrl.value.trim()
  return u.startsWith('https://www.notion.so/') || u.startsWith('https://app.notion.com/')
})

// Notion side-peek: when the URL embeds `?p=<32hex>`, the path component is a
// parent page / database and the actual page being viewed sits in the query.
// Ask the user explicitly which one they want to bootstrap the workspace from.
const notionUrlHasPanelPeek = computed(() => /[?&]p=[0-9a-f]{32}(?:[&#]|$)/i.test(notionUrl.value))
const notionPageChoice = ref<'panel' | 'parent'>('panel')

function getEffectiveNotionUrl(): string {
  const raw = notionUrl.value.trim()
  if (notionPageChoice.value === 'parent' && notionUrlHasPanelPeek.value) {
    return raw
      .replace(/([?&])p=[0-9a-f]{32}(?=[&#]|$)/i, '$1')
      .replace(/([?&])pm=[a-z]+(?=[&#]|$)/i, '$1')
      .replace(/[?&]+$/, '')
      .replace(/\?&/, '?')
  }
  return raw
}

// Manual tasks / criteria (when no Notion ticket)
const manualTasks = ref<string[]>([])
const manualCriteria = ref<string[]>([])
const newManualTask = ref('')
const newManualCriterion = ref('')

const showManualSections = computed(() => {
  return !useNotion.value || !isValidNotionUrl.value
})

function addManualTask() {
  const trimmed = newManualTask.value.trim()
  if (!trimmed) return
  manualTasks.value.push(trimmed)
  newManualTask.value = ''
}

function removeManualTask(idx: number) {
  manualTasks.value.splice(idx, 1)
}

function addManualCriterion() {
  const trimmed = newManualCriterion.value.trim()
  if (!trimmed) return
  manualCriteria.value.push(trimmed)
  newManualCriterion.value = ''
}

function removeManualCriterion(idx: number) {
  manualCriteria.value.splice(idx, 1)
}

function toggleNotion() {
  useNotion.value = !useNotion.value
  if (!useNotion.value) notionUrl.value = ''
}

const useSentry = ref(false)
// Ticket group launch: the Notion page becomes a master workspace with one sub-workspace per ticket.
const launchGroup = ref(false)
const groupTickets = ref<GroupTicketInput[]>([])
const groupInstructions = ref('')
const groupFromParentBranch = ref(false)
const groupStartWorking = ref(true)
const groupActive = computed(
  () =>
    launchGroup.value &&
    useNotion.value &&
    isValidNotionUrl.value &&
    !useSentry.value &&
    // Read lazily: declared further down.
    !useExistingWorktree.value,
)
const groupWaits = computed(() => groupActive.value && !groupStartWorking.value)
// Derived, so waiting never erases the user's auto-loop preference.
const effectiveAutoLoop = computed(() => autoLoop.value && !groupWaits.value)
const autoLoopSessionMode = ref<'per_task' | 'continuous'>('per_task')
const autoLoopFinalReview = ref<AutoLoopReviewConfiguration | null>(null)
// NOTE: auto-loop no longer mutates `agentPermissionMode` directly. Doing so
// used to permanently clobber the user's stored preference (e.g. 'plan')
// with 'bypass' the moment auto-loop was enabled, so turning auto-loop back
// off could never restore what the user actually picked. `resolvedOverrides`
// (see below) now derives the effective, send-to-server mode from the raw
// preference + autoLoop on every read — for both the request payload and
// everywhere the mode is displayed — without ever touching the ref itself.

const workspaceTemplatesStore = useWorkspaceTemplatesStore()

/** The slice of the form a preset describes, read from the refs in one place. */
function presetFormState(): PresetFormState {
  return {
    projectPath: projectPath.value,
    sourceBranch: branch.value ?? '',
    branchType: branchType.value,
    engine: selectedEngineId.value,
    model: model.value,
    reasoningEffort: reasoningEffort.value,
    agentPermissionMode: agentPermissionMode.value,
    autoLoop: autoLoop.value,
    autoLoopSessionMode: autoLoopSessionMode.value,
    autoLoopFinalReview: autoLoopFinalReview.value,
    brainstormModel: brainstormModel.value,
    brainstormReasoningEffort: brainstormReasoningEffort.value,
    skipSetupScript: skipSetupScript.value,
    description: description.value,
    tasks: manualTasks.value,
    acceptanceCriteria: manualCriteria.value,
    tags: workspaceTags.value,
  }
}

/**
 * Write a preset into the refs. Engine first: the watchers on
 * `selectedEngineId` normalise model / effort / permission mode against the
 * new engine's catalogue, and `nextTick` lets them run before the preset's own
 * values land — otherwise a watcher would overwrite what the preset just set.
 */
async function applyPresetToForm(preset: WorkspacePreset): Promise<void> {
  if (preset.projectPath && preset.projectPath !== projectPath.value) {
    if (settingsStore.projectPaths.includes(preset.projectPath)) {
      projectPath.value = preset.projectPath
      await nextTick() // Apply the target project's defaults before overlaying the preset.
    } else $q.notify({ type: 'warning', message: t('createPage.presetProjectUnknown'), position: 'top' })
  }
  const next = applyPreset(presetFormState(), preset)
  selectedEngineId.value = next.engine
  await nextTick()
  branch.value = next.sourceBranch || null
  branchType.value = next.branchType
  // `watch(model)` restores the effort memorised for the new model; let it run
  // first so the preset's effort is what ends up (and gets memorised).
  model.value = next.model
  brainstormModel.value = next.brainstormModel
  await nextTick()
  reasoningEffort.value = next.reasoningEffort
  brainstormReasoningEffort.value = next.brainstormReasoningEffort
  if (submitting.value && preset.agentPermissionMode !== undefined) permissionEditedWhileSubmitting = true
  agentPermissionMode.value = next.agentPermissionMode
  autoLoop.value = next.autoLoop
  autoLoopSessionMode.value = next.autoLoopSessionMode
  autoLoopFinalReview.value = next.autoLoopFinalReview ?? null
  skipSetupScript.value = next.skipSetupScript
  description.value = next.description
  manualTasks.value = next.tasks
  manualCriteria.value = next.acceptanceCriteria
  workspaceTags.value = next.tags.filter((tag) => createTagOptions.value.includes(tag))
  // The engine watcher ran at the nextTick above, BEFORE these writes: clamp
  // a stale model id or an unsupported permission mode / effort now.
  normaliseForEngine()
}

// ── Templates ────────────────────────────────────────────────────────────────
const selectedTemplateId = ref<string | null>(null)
/** Templates with no project, plus those pinned to the selected one. */
const templateOptions = computed(() => [
  { value: null, label: t('createPage.fromTemplateNone') },
  ...workspaceTemplatesStore.templates
    .filter((tpl) => !tpl.preset.projectPath || tpl.preset.projectPath === projectPath.value)
    .map((tpl) => ({ value: tpl.id, label: tpl.name })),
])

async function onTemplateSelected(id: string | null): Promise<void> {
  selectedTemplateId.value = id
  if (!id) return
  const template = workspaceTemplatesStore.templates.find((tpl) => tpl.id === id)
  if (!template) return
  await applyPresetToForm(template.preset)
  // Reset so re-picking the same template re-applies it and no stale selection
  // lingers once the project (and thus the option list) changes.
  selectedTemplateId.value = null
  $q.notify({ type: 'info', message: t('createPage.templateApplied', { name: template.name }), position: 'top' })
}

const saveTemplateDialog = ref(false)
const saveTemplateName = ref('')
const savingTemplate = ref(false)

function confirmTemplateOverwrite(existingName: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    $q.dialog({
      title: t('createPage.saveTemplateTitle'),
      message: t('createPage.saveTemplateOverwrite', { name: existingName }),
      cancel: true,
      persistent: true,
      dark: true,
    })
      .onOk(() => resolve(true))
      .onCancel(() => resolve(false))
      .onDismiss(() => resolve(false))
  })
}

async function saveAsTemplate(): Promise<void> {
  const name = saveTemplateName.value.trim()
  if (!name || savingTemplate.value) return
  savingTemplate.value = true
  const preset = capturePreset(presetFormState())
  /** Prompt, then overwrite. Resolves to the saved name, or null when declined. */
  const overwrite = async (existing: { id: string; name: string }): Promise<string | null> => {
    if (!(await confirmTemplateOverwrite(existing.name))) return null
    await workspaceTemplatesStore.updateTemplate(existing.id, { preset })
    return existing.name
  }
  try {
    let savedName: string | null
    const existing = workspaceTemplatesStore.findByName(name)
    if (existing) {
      savedName = await overwrite(existing)
    } else {
      try {
        await workspaceTemplatesStore.createTemplate({ name, preset })
        savedName = name
      } catch (err) {
        // The local list can be stale (another tab, Settings): on a name
        // conflict the server knows about, refresh and offer the overwrite.
        if (!(err instanceof ApiError && err.status === 409)) throw err
        await workspaceTemplatesStore.fetchTemplates()
        const remote = workspaceTemplatesStore.findByName(name)
        if (!remote) throw err
        savedName = await overwrite(remote)
      }
    }
    if (savedName === null) return
    saveTemplateDialog.value = false
    saveTemplateName.value = ''
    $q.notify({ type: 'positive', message: t('createPage.templateSaved', { name: savedName }), position: 'top' })
  } catch (err) {
    const message = err instanceof ApiError ? err.message : t('createPage.templateSaveFailed')
    $q.notify({ type: 'negative', message, position: 'top' })
  } finally {
    savingTemplate.value = false
  }
}

const sprintStore = useSprintStore()
const showSprints = computed(() => settingsStore.loaded && sprintStore.enabled)
const sprintId = ref<string | null>(
  !sprintStore.enabled || sprintStore.active === ALL_SPRINTS || sprintStore.active === NO_SPRINT
    ? null
    : sprintStore.active,
)
const creatingSprint = ref(false)
function createSprint() {
  if (!showSprints.value || creatingSprint.value || submitting.value) return
  const dialog = $q.dialog({
    title: t('sprints.create'),
    dark: true,
    prompt: { model: '', type: 'text', isValid: (name: string) => !!name.trim() && name.trim().length <= 100 },
    cancel: true,
  })
  watchSprintDialog(dialog)
  dialog.onOk(async (name: string) => {
    creatingSprint.value = true
    try {
      const sprint = await sprintStore.create(name.trim())
      if (!showSprints.value) return
      if (sprint) sprintId.value = sprint.id
      else $q.notify({ type: 'warning', message: t('sprints.error') })
    } catch (error) {
      $q.notify({ type: 'negative', message: error instanceof Error ? error.message : t('sprints.error') })
    } finally {
      creatingSprint.value = false
    }
  })
}
const sprintOptions = computed(() => [
  { label: t('sprints.none'), value: null },
  ...sprintStore.sprints.map((s) => ({ label: s.name, value: s.id })),
])
// WorkspaceList loads the shared catalogue, including on reactivation.
watch(
  () =>
    sprintStore.enabled &&
    (!sprintStore.loaded || sprintOptions.value.some((option) => option.value === sprintId.value)),
  (valid) => {
    if (!valid) sprintId.value = null
  },
  { immediate: true },
)

// ── Duplication ───────────────────────────────────────────────────────────────
const duplicatedFrom = ref<string | null>(null)
const duplicateRequest = createLatestRequest()
let appliedDuplicate: AbortSignal | undefined

/** Last `?from=` id applied, so the same query is not replayed twice in a row. */
const lastDuplicateFrom = ref<string | null>(null)

/** `/create?from=<workspaceId>`: prefill the form from an existing workspace. */
async function applyDuplicateFromQuery(): Promise<void> {
  const from = route.query.from
  if (typeof from !== 'string' || !from) {
    duplicateRequest.abort()
    lastDuplicateFrom.value = null
    return
  }
  if (from === lastDuplicateFrom.value) return
  lastDuplicateFrom.value = from
  const signal = duplicateRequest.begin()
  if (store.workspaces.length === 0) await store.fetchWorkspaces()
  if (signal.aborted) return
  if (!store.archivedLoaded && !store.workspaces.some((w) => w.id === from)) await store.fetchArchivedWorkspaces()
  if (!signal.aborted) await loadDuplicateSource(from, signal)
}

async function loadDuplicateSource(workspaceId: string, signal: AbortSignal): Promise<void> {
  try {
    const res = await apiFetchResponse(`/api/workspaces/${encodeURIComponent(workspaceId)}/preset`, { signal })
    if (!res.ok) throw await apiResponseError(res)
    const { preset } = (await res.json()) as { preset: WorkspacePreset }
    if (signal.aborted) return
    await applyPresetToForm(preset)
    if (signal.aborted) return
    appliedDuplicate = signal
    const source =
      store.workspaces.find((w) => w.id === workspaceId) ?? store.archived.find((w) => w.id === workspaceId)
    sprintId.value = showSprints.value ? (source?.sprintId ?? null) : null
    const sourceName = source?.name ?? workspaceId
    duplicatedFrom.value = sourceName
    workspaceName.value = `${sourceName} ${t('createPage.copySuffix')}`.slice(0, 80)
  } catch (err) {
    if (signal.aborted) return
    lastDuplicateFrom.value = null
    console.error('[create] duplicate source failed to load:', err)
    $q.notify({ type: 'negative', message: t('createPage.duplicateLoadFailed'), position: 'top' })
  }
}

function toggleAutoLoop() {
  autoLoop.value = !autoLoop.value
  // Seed the brainstorm-model select with the current execution model so
  // leaving it untouched is a no-op (same model everywhere, today's
  // behavior). Only runs on a real user click — NOT during the onMounted
  // prefs restore below, which sets `autoLoop.value` directly and restores
  // `brainstormModel` from localStorage instead.
  if (autoLoop.value) {
    brainstormModel.value = model.value
  }
}
const sentryUrl = ref('')
const isValidSentryUrl = computed(() => /\/issues\/\d+/.test(sentryUrl.value.trim()))

function toggleSentry() {
  useSentry.value = !useSentry.value
  if (!useSentry.value) sentryUrl.value = ''
}

// Existing-worktree reuse: instead of creating a new worktree under
// `<projectPath>/.worktrees/<workingBranch>`, the user can attach an existing
// orphan worktree (no Kōbō workspace currently owns it). Backend forces
// `worktreeOwned=false` + `skipSetupScript=true` for ordinary reuse. A PR
// checkout starts with setup skipped but allows the user to opt in.
const useExistingWorktree = ref(false)
const selectedWorktreePath = ref<string | null>(null)
const orphanWorktrees = ref<Array<{ path: string; branch: string; head: string; suggestedSourceBranch: string }>>([])
const loadingOrphanWorktrees = ref(false)

// PR checkout flow: import a workspace from an existing forge pull request
// instead of starting fresh. `canImportFromPr` reflects whether the CURRENT
// project's forge can list PRs at all (only knowable via a network call,
// unlike the Notion/Sentry toggles which read a synchronous global setting).
// Once `PrCheckoutStepper` resolves, the Git-project section is locked to the
// resulting worktree/branch — see `prCheckoutLocked`.
const canImportFromPr = ref(false)
const showPrPicker = ref(false)
const showPrCheckoutStepper = ref(false)
const selectedPr = ref<PullRequestSummary | null>(null)
// What the last PR import wrote into name / description, so importing another
// PR after unlocking replaces those values but never an edit the user made.
const lastPrefill = ref<{ name: string; description: string } | null>(null)
const prCheckoutLocked = ref(false)
const lockedPrNumber = ref<number | null>(null)
// Captured separately from `selectedPr` because that ref is cleared whenever
// the stepper dialog closes (see the watcher below) — including on the
// success path, before the user ever clicks "Create workspace". `handleCreate`
// must read the PR URL from here, not from `selectedPr.value.url`.
const lockedPrUrl = ref<string | null>(null)

async function checkPrImportCapability(path: string, signal: AbortSignal) {
  try {
    const res = await apiFetchStatus(`/api/pull-requests?projectPath=${encodeURIComponent(path)}&perPage=1`, { signal })
    // A 403 means the forge can't list PRs (or none is configured); any other
    // non-ok status or network failure also means "can't" — fail closed
    // rather than showing a button that will error when clicked.
    if (!signal.aborted) canImportFromPr.value = res.ok
  } catch {
    if (!signal.aborted) canImportFromPr.value = false
  }
}

function onPrSelected(pr: PullRequestSummary) {
  showPrPicker.value = false
  selectedPr.value = pr
  showPrCheckoutStepper.value = true
}

function onPrOpenWorkspace(workspaceId: string) {
  showPrCheckoutStepper.value = false
  void router.push({ name: 'workspace', params: { id: workspaceId } })
}

function onPrResolved(result: {
  worktreePath: string
  workingBranch: string
  sourceBranch: string
  applied: unknown[]
}) {
  showPrCheckoutStepper.value = false
  showPrPicker.value = false
  useExistingWorktree.value = true
  selectedWorktreePath.value = result.worktreePath
  branch.value = result.sourceBranch
  prCheckoutLocked.value = true
  skipSetupScript.value = true
  lockedPrNumber.value = selectedPr.value?.number ?? null
  lockedPrUrl.value = selectedPr.value?.url ?? null
  if (selectedPr.value) {
    const filled = prefillFromPr(
      selectedPr.value,
      { name: workspaceName.value, description: description.value },
      t,
      lastPrefill.value ?? undefined,
    )
    workspaceName.value = filled.name
    description.value = filled.description
    lastPrefill.value = filled
  }
  $q.notify({
    type: 'positive',
    message: t('createPage.prReadyToCreate', { number: lockedPrNumber.value ?? '' }),
    position: 'top',
    timeout: 4000,
  })
}

// The stepper's Cancel button and its successful "resolved" path both close
// the dialog the same way (`update:modelValue: false`), with no signal
// distinguishing abandonment from success. Clear `selectedPr` whenever the
// dialog closes, for ANY reason: on a genuine cancel this prevents the
// picked-but-abandoned PR from leaking into `handleCreate`'s `prUrl` payload.
// On a successful resolve this is also safe — `onPrResolved` above has
// already copied everything `handleCreate` needs (worktree path, branch, lock
// state, AND the PR url into `lockedPrUrl`) into other refs before this
// watcher runs, so `selectedPr` itself is disposable either way.
watch(showPrCheckoutStepper, (isOpen) => {
  if (!isOpen) selectedPr.value = null
})

// Escape hatch for `prCheckoutLocked`: once a PR checkout resolves, the
// worktree-mode toggle / project / branch fields lock to the imported PR with
// no other way to change course short of reloading the page. Unlocking
// restores the "new worktree" defaults so the user can pick a different
// project/branch or abandon the PR import entirely.
function unlockPrCheckout() {
  prCheckoutLocked.value = false
  useExistingWorktree.value = false
  selectedWorktreePath.value = null
  branch.value = null
  selectedPr.value = null
  lastPrefill.value = null
  lockedPrNumber.value = null
  lockedPrUrl.value = null
}

// Single source of truth for both silent overrides this form applies
// (forced skip-setup-script on worktree reuse).
// The template and the request payload both read from here, so what the UI
// displays can never drift from what actually goes out over the wire.
const resolvedOverrides = computed(() =>
  resolveCreateOverrides({
    useExistingWorktree: useExistingWorktree.value,
    prCheckout: prCheckoutLocked.value,
    skipSetupScript: skipSetupScript.value,
    autoLoop: autoLoop.value,
    agentPermissionMode: agentPermissionMode.value,
  }),
)

// A slow answer for a project the user already left must not overwrite the
// current project's list.
const orphansRequest = createLatestRequest()

async function fetchOrphans() {
  const signal = orphansRequest.begin()
  if (!projectPath.value.trim()) {
    orphanWorktrees.value = []
    loadingOrphanWorktrees.value = false
    return
  }
  loadingOrphanWorktrees.value = true
  try {
    const orphans = await store.fetchOrphanWorktrees(projectPath.value.trim())
    if (orphansRequest.isCurrent(signal)) orphanWorktrees.value = orphans
  } catch {
    if (orphansRequest.isCurrent(signal)) orphanWorktrees.value = []
  } finally {
    if (orphansRequest.isCurrent(signal)) loadingOrphanWorktrees.value = false
  }
}

function toggleExistingWorktree() {
  useExistingWorktree.value = !useExistingWorktree.value
  if (useExistingWorktree.value) {
    // Reuse mode is mutually exclusive with Notion / Sentry imports — wipe
    // any in-flight state so the user can't submit a stale URL alongside.
    useNotion.value = false
    notionUrl.value = ''
    useSentry.value = false
    sentryUrl.value = ''
    // Reused worktree is presumed already set up — re-running the setup
    // script could destroy state. Only PR imports allow opting back in.
    skipSetupScript.value = true
    void fetchOrphans()
  } else {
    selectedWorktreePath.value = null
  }
}

function setWorktreeMode(mode: string | number | null) {
  const shouldUseExisting = mode === 'existing'
  if (shouldUseExisting !== useExistingWorktree.value) toggleExistingWorktree()
}

watch(selectedWorktreePath, (newPath) => {
  if (!newPath) return
  const wt = orphanWorktrees.value.find((w) => w.path === newPath)
  if (wt) branch.value = wt.suggestedSourceBranch
  // A reused worktree is presumed already set up — re-running the setup
  // script could destroy state (db reset, node_modules wipe, etc.).
  skipSetupScript.value = true
})

// Fetch branches when project path changes
async function fetchBranches(path: string, signal: AbortSignal) {
  try {
    const res = await apiFetchResponse(`/api/git/branches?path=${encodeURIComponent(path)}`, { signal })
    if (!res.ok) throw await apiResponseError(res)
    const data = await res.json()
    if (signal.aborted) return
    branches.value = data.local ?? data.branches ?? []
    if (branches.value.length > 0 && !branch.value) {
      branch.value = branches.value[0] ?? null
    }
  } catch {
    if (signal.aborted) return
    branches.value = []
    branch.value = null
  } finally {
    if (!signal.aborted) loadingBranches.value = false
  }
}

// Auto-fill from settings when a known project is selected
function applyProjectDefaults(path: string) {
  const project = settingsStore.getProjectByPath(path)
  // Only replace an untouched template, including when leaving a known project.
  if (!description.value || description.value === injectedProjectPrompt.value) {
    injectedProjectPrompt.value = project?.taskPromptTemplate ?? ''
    description.value = injectedProjectPrompt.value
  }
  if (project) {
    if (project.defaultSourceBranch) {
      branch.value = project.defaultSourceBranch
    }
    // Pick a model that's valid for the currently selected engine. Cascade:
    //   1. Project default (if in the engine's catalogue)
    //   2. Global per-engine default
    //   3. Leave model untouched (CreatePage's engine watcher already keeps
    //      it consistent with the selected engine).
    const validIds = modelOptions.value.map((m) => m.value)
    if (project.defaultModel && validIds.includes(project.defaultModel)) {
      model.value = project.defaultModel
    } else {
      const globalDefault = settingsStore.global.defaultModelByEngine?.[selectedEngineId.value]
      if (
        typeof globalDefault === 'string' &&
        (selectedEngineId.value === 'mistral-vibe' || validIds.includes(globalDefault))
      ) {
        model.value = globalDefault
      }
    }
  }
  if (selectedEngineId.value !== 'mistral-vibe' || agentPermissionMode.value !== 'plan')
    agentPermissionMode.value = deriveDefaultAgentPermissionMode(path, selectedEngineId.value)
}

// Only debounce network reads. A quick submit must never use another project's
// branch, permissions, PR support or worktree.
watch(projectPath, (value, _, onCleanup) => {
  const path = value.trim()
  branch.value = null
  branches.value = []
  branchFilterOptions.value = []
  canImportFromPr.value = false
  selectedWorktreePath.value = null
  orphanWorktrees.value = []
  loadingBranches.value = !!path
  loadingOrphanWorktrees.value = false
  workflowPolicy.value = {}
  applyProjectDefaults(path)
  if (!path) return
  const controller = new AbortController()
  const timer = setTimeout(() => {
    void fetchBranches(path, controller.signal)
    void checkPrImportCapability(path, controller.signal)
    if (useExistingWorktree.value) void fetchOrphans()
  }, 500)
  onCleanup(() => {
    clearTimeout(timer)
    controller.abort()
    orphansRequest.abort()
  })
})

// Filter project paths for the q-select. The field now displays project names,
// so match against both the path and the resolved name (covers custom display
// names that differ from the folder basename).
function filterProjectPaths(val: string, update: (fn: () => void) => void) {
  const needle = val.toLowerCase()
  update(() => {
    pathFilterOptions.value = settingsStore.projectPaths.filter(
      (p) => p.toLowerCase().includes(needle) || projectNameForPath(p).toLowerCase().includes(needle),
    )
  })
}

// Quasar re-emits the selected label on blur. Keep the exact repository for shared names and free paths.
function onProjectPathInput(val: string) {
  if (settingsStore.projectPaths.includes(projectPath.value) && projectNameForPath(projectPath.value) === val) return
  const known = /[/\\]/.test(val) ? undefined : settingsStore.projectPaths.find((p) => projectNameForPath(p) === val)
  projectPath.value = known ?? val
}

// Setup can be reopened while this page is already mounted: query changes must
// still select the chosen engine/project through the ordinary defaults watchers.
watch([() => route.query.engine, () => route.query.project, () => route.query.setupRequest], ([engine, project]) => {
  if (!settingsStore.loaded) return
  if (engine === 'claude-code' || engine === 'codex' || engine === 'mistral-vibe') selectedEngineId.value = engine
  if (typeof project === 'string' && settingsStore.projectPaths.includes(project)) projectPath.value = project
})

// Fetch settings + available engines on mount. The engine list powers the
// engine selector and drives the model / effort / permission options.
onMounted(async () => {
  // Only a form the user actually filled in is worth defending — a pristine
  // page must never prompt.
  registerUnsavedScope(
    'create:form',
    () =>
      (!submitting.value || editedWhileSubmitting) &&
      (workspaceName.value.trim().length > 0 ||
        (description.value.trim().length > 0 && description.value !== injectedProjectPrompt.value) ||
        notionUrl.value.trim().length > 0 ||
        sentryUrl.value.trim().length > 0 ||
        creationAttachments.value.length > 0 ||
        manualTasks.value.length > 0 ||
        manualCriteria.value.length > 0),
  )

  // Await settings before engines so permission-mode derivation sees the
  // project list. Re-derive after to fix a possible race with applyProjectDefaults.
  await settingsStore.fetchSettings()
  if (disposed) return

  // The setup flow hands off to the ordinary creation form; it never starts an agent itself.
  const setupEngine = route.query.engine
  if (setupEngine === 'claude-code' || setupEngine === 'codex' || setupEngine === 'mistral-vibe')
    selectedEngineId.value = setupEngine
  // Restore global defaults before the selected project applies its own.
  normaliseForEngine(true)

  // Default the branch-type selector to the first configured prefix when the
  // current value isn't part of the user's list (e.g. legacy 'feature' default
  // but the user renamed/removed it).
  const branchPrefixes = settingsStore.global.branchPrefixes
  if (branchPrefixes.length > 0 && !branchPrefixes.includes(branchType.value)) {
    branchType.value = branchPrefixes[0]
  }

  // Restore last-used inputs from localStorage. The projectPath is only
  // restored when it's still a known project — a stale path silently falls
  // back to empty rather than re-displaying a dead value.
  const prefs = loadCreatePagePrefs()
  autoLoopFinalReview.value = prefs.autoLoopFinalReview ?? null
  reasoningEffortByModel.value = prefs.reasoningEffortByModel ?? {}
  if (prefs.autoLoop === true) {
    autoLoop.value = true
  }
  if (prefs.autoLoopSessionMode === 'continuous') {
    autoLoopSessionMode.value = 'continuous'
  }
  if (prefs.autoLoop === true && prefs.brainstormModel) {
    brainstormModel.value = prefs.brainstormModel
  }
  if (prefs.projectPath && settingsStore.projectPaths.includes(prefs.projectPath)) {
    projectPath.value = prefs.projectPath
  }
  const setupProject = route.query.project
  if (typeof setupProject === 'string' && settingsStore.projectPaths.includes(setupProject)) {
    projectPath.value = setupProject
  }

  if (selectedEngineId.value !== 'mistral-vibe' || agentPermissionMode.value !== 'plan')
    agentPermissionMode.value = deriveDefaultAgentPermissionMode(projectPath.value, selectedEngineId.value)
  try {
    const res = await apiFetchResponse('/api/engines')
    if (res.ok) {
      engines.value = (await res.json()) as EngineDto[]
    }
  } catch {
    // Best-effort: the legacy hardcoded fallback keeps the form usable.
  }

  if (disposed) return
  const savedEffort = reasoningEffortByModel.value[model.value]
  if (
    savedEffort &&
    (selectedEngineId.value === 'mistral-vibe' || reasoningOptions.value.some((option) => option.value === savedEffort))
  ) {
    reasoningEffort.value = savedEffort
  }
  if (selectedEngineId.value !== 'mistral-vibe') {
    const validIds = modelOptions.value.map((m) => m.value)
    if (validIds.length > 0 && !validIds.includes(brainstormModel.value)) {
      brainstormModel.value = validIds.includes('auto') ? 'auto' : (validIds[0] ?? 'auto')
    }
  }
  window.addEventListener('keydown', onCreateWindowKeyDown)
  window.addEventListener('keyup', onCreateWindowKeyUp)
  window.addEventListener('blur', onCreateWindowBlur)
  document.addEventListener('visibilitychange', onCreateVisibilityChange)
  void workspaceTemplatesStore.fetchTemplates()
  // Loaded after the prefs so the duplicate source wins over the remembered
  // defaults.
  await applyDuplicateFromQuery()
  // After the awaits: the anchor gates must see the form as it will be shown.
  if (!disposed) scheduleAutoRun('create')
})

// The drawer stays visible on /create, so "Duplicate" from a card while already
// here only changes the route query — react to it, not just to mount.
watch(
  () => route.query.from,
  () => {
    void applyDuplicateFromQuery()
  },
)

onUnmounted(() => {
  disposed = true
  duplicateRequest.abort()
  window.removeEventListener('keydown', onCreateWindowKeyDown)
  window.removeEventListener('keyup', onCreateWindowKeyUp)
  window.removeEventListener('blur', onCreateWindowBlur)
  document.removeEventListener('visibilitychange', onCreateVisibilityChange)
  unregisterUnsavedScope('create:form')
  if (createVoiceTimeoutRef.value) {
    clearTimeout(createVoiceTimeoutRef.value)
    createVoiceTimeoutRef.value = null
  }
  void stopCreateVoiceCapture()
})

// Convert text to kebab-case feature branch name.
// Strips diacritics via NFD decomposition before removing non-ASCII so that
// accented letters (é→e, è→e, ç→c, etc.) are preserved rather than dropped.
function toKebabCase(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .substring(0, 50)
    .replace(/^-|-$/g, '')
}

// No client-side name extraction from Notion URL slugs — they lose accents and
// produce unreadable text. The server extracts the real title (with accents) via
// the Notion API after workspace creation and updates the name automatically.

// Get the final workspace name
function getFinalName(): string {
  if (workspaceName.value.trim()) return workspaceName.value.trim().substring(0, 80)
  if (!useNotion.value && !useSentry.value && description.value.trim()) {
    const firstLine = description.value.trim().split('\n')[0] ?? ''
    return firstLine.substring(0, 80) || 'workspace'
  }
  return 'workspace'
}

// Extract a branch-safe name from a Notion URL slug.
// If the slug contains a ticket ID (TK-XXXX), it is placed first so the branch
// name becomes "TK-1122--rest-of-slug", making it easy to trace in git.
function branchNameFromNotionUrl(url: string): string {
  let raw: string
  try {
    const segment = new URL(url).pathname.split('/').pop() ?? ''
    raw = decodeURIComponent(segment).replace(/-[0-9a-f]{12,}$/i, '')
  } catch {
    return ''
  }

  // Extract ticket ID (TK-XXXX) anywhere in the slug
  const ticketMatch = raw.match(/tk-(\d+)/i)
  if (ticketMatch) {
    const ticketId = `TK-${ticketMatch[1]}`
    const rest = toKebabCase(raw.replace(ticketMatch[0], '')).substring(0, 40)
    return rest ? `${ticketId}--${rest}` : ticketId
  }

  return toKebabCase(raw)
}

const branchNamePending = computed(() => !(useNotion.value && isValidNotionUrl.value) && getFinalName() === 'workspace')
const workingBranch = computed(() => {
  const slug =
    useNotion.value && isValidNotionUrl.value
      ? branchNameFromNotionUrl(getEffectiveNotionUrl())
      : branchNamePending.value
        ? ''
        : toKebabCase(getFinalName())
  return `${branchType.value}/${slug || `task-${Date.now()}`}`
})
const workingBranchPreview = computed(() =>
  branchNamePending.value ? `${branchType.value}/${t('createPage.branchNamePending')}` : workingBranch.value,
)

// ── Validation par champ ─────────────────────────────────────────────────────
// La validation ne produisait qu'une notification : sur une page de ~2 000 px
// de haut, l'utilisateur lisait le message sans savoir OÙ corriger. On marque
// donc le champ fautif et on défile jusqu'à lui.
type CreateField = 'name' | 'description' | 'notionUrl' | 'sentryUrl' | 'projectPath' | 'branch'

const fieldError = ref<CreateField | null>(null)
const fieldErrorMessage = ref('')

const nameFieldRef = ref<{ $el?: HTMLElement; focus?: () => void } | null>(null)
const notionFieldRef = ref<{ $el?: HTMLElement; focus?: () => void } | null>(null)
const sentryFieldRef = ref<{ $el?: HTMLElement; focus?: () => void } | null>(null)
const projectFieldRef = ref<{ $el?: HTMLElement; focus?: () => void } | null>(null)
const branchFieldRef = ref<{ $el?: HTMLElement; focus?: () => void } | null>(null)

function fieldRefFor(field: CreateField) {
  switch (field) {
    case 'name':
      return nameFieldRef.value
    case 'description':
      return descriptionRef.value
    case 'notionUrl':
      return notionFieldRef.value
    case 'sentryUrl':
      return sentryFieldRef.value
    case 'projectPath':
      return projectFieldRef.value
    case 'branch':
      return branchFieldRef.value
  }
}

/** Marquer, faire défiler jusqu'au champ, puis lui donner le focus. */
async function revealField(field: CreateField, message: string): Promise<void> {
  fieldError.value = field
  fieldErrorMessage.value = message
  await nextTick()
  const target = fieldRefFor(field)
  const el = (target as { $el?: HTMLElement } | null)?.$el ?? (target as unknown as HTMLElement | null)
  // `block: 'center'` plutôt que `'start'` : le champ ne se retrouve pas collé
  // sous l'en-tête collant.
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  ;(target as { focus?: () => void } | null)?.focus?.()
}

/** Effacer le marquage dès que l'utilisateur touche à quoi que ce soit. */
watch([workspaceName, description, notionUrl, sentryUrl, projectPath, branch], () => {
  if (fieldError.value !== null) {
    fieldError.value = null
    fieldErrorMessage.value = ''
  }
})

// Form validation — retourne le CHAMP fautif en plus du message, pour que
// l'appelant puisse le marquer et défiler jusqu'à lui.
function validate(): { field: CreateField; message: string } | null {
  if (useNotion.value && !isValidNotionUrl.value) {
    return { field: 'notionUrl', message: t('createPage.validationNotionUrl') }
  }
  if (groupActive.value && groupTickets.value.length === 0) {
    return { field: 'notionUrl', message: t('ticketGroup.noTickets') }
  }
  const ticketLoop = groupActive.value ? findTicketLoop(groupTickets.value) : null
  if (ticketLoop) {
    const tickets = ticketLoop.map((ticket) => ticketLabel(ticket.title)).join(' → ')
    return { field: 'notionUrl', message: t('ticketGroup.loop', { tickets }) }
  }
  if (useSentry.value && !isValidSentryUrl.value) {
    return { field: 'sentryUrl', message: t('createPage.sentryValidation') }
  }
  // Description is optional when Notion or Sentry provides the workspace context
  if (!useNotion.value && !useSentry.value && !description.value.trim() && creationAttachments.value.length === 0) {
    return { field: 'description', message: t('attachments.descriptionRequired') }
  }
  if (!useNotion.value && !useSentry.value && (!getFinalName() || getFinalName() === 'workspace')) {
    if (!workspaceName.value.trim() && !description.value.trim()) {
      return { field: 'name', message: t('createPage.validationName') }
    }
  }
  if (!projectPath.value.trim()) {
    return { field: 'projectPath', message: t('createPage.validationPath') }
  }
  if (!branch.value) {
    return { field: 'branch', message: t('createPage.validationBranch') }
  }
  return null
}

// Submit form
async function handleCreate() {
  // The Ctrl/Cmd+Enter shortcut calls this directly, bypassing the submit
  // button's `:disable="submitting"` — guard here too, or a key-repeat /
  // fast double-press fires two concurrent POST /api/workspaces calls,
  // creating two duplicate workspaces from one user action.
  if (submitting.value || creatingSprint.value || !permissionModeSupported.value) return

  const error = validate()
  if (error) {
    $q.notify({
      type: 'negative',
      message: `${error.message} — ${t('createPage.validationFocusHint')}`,
      position: 'top',
    })
    void revealField(error.field, error.message)
    return
  }

  if (useExistingWorktree.value && !selectedWorktreePath.value) {
    $q.notify({ type: 'negative', message: t('createPage.pickWorktreeRequired'), position: 'top' })
    return
  }

  submitting.value = true
  const wsStoreForProgress = useWebSocketStore()

  const name = getFinalName()
  const submittedDuplicate = appliedDuplicate
  const submittedPrefs = {
    projectPath: projectPath.value.trim(),
    autoLoop: autoLoop.value,
    autoLoopSessionMode: autoLoopSessionMode.value,
    autoLoopFinalReview: autoLoopFinalReview.value,
    ...(autoLoop.value ? { brainstormModel: brainstormModel.value } : {}),
    reasoningEffortByModel: { ...reasoningEffortByModel.value, [model.value]: reasoningEffort.value },
  }

  // Setup scripts can take minutes. Keep anything the user edited in the meantime.
  editedWhileSubmitting = false
  permissionEditedWhileSubmitting = false
  const unchangedActions = new Set(WORKFLOW_ACTIONS)
  const stopWatchingOverrides = watch(
    [agentPermissionMode, workflowPolicy],
    ([mode, policy], [previousMode, previousPolicy]) => {
      if (mode !== previousMode) permissionEditedWhileSubmitting = true
      for (const action of unchangedActions) {
        if (policy[action] !== previousPolicy[action]) unchangedActions.delete(action)
      }
    },
    { flush: 'sync' },
  )
  const stopWatching = watch(
    [
      workspaceName,
      description,
      creationAttachments,
      manualTasks,
      manualCriteria,
      workspaceTags,
      projectPath,
      selectedWorktreePath,
      notionUrl,
      sentryUrl,
      useNotion,
      useSentry,
      launchGroup,
      groupTickets,
      groupInstructions,
      groupFromParentBranch,
      groupStartWorking,
    ],
    () => {
      editedWhileSubmitting = true
    },
    { deep: true, flush: 'sync' },
  )
  const groupSize = groupActive.value ? groupTickets.value.length : 0
  let created: Workspace | undefined
  try {
    created = await createOneWorkspace(
      {
        engine: selectedEngineId.value,
        name,
        workingBranch: workingBranch.value,
        model: model.value,
        reasoningEffort: reasoningEffort.value,
        agentPermissionMode: resolvedOverrides.value.agentPermissionMode,
      },
      wsStoreForProgress,
    )
  } catch (err) {
    // The server undoes what it created when a step fails — every step past
    // `create-record` — so there is nothing half-built to navigate to, only an
    // error worth reading. The message itself flags whatever the rollback
    // could not reach. The step name is the whole point: "it failed" is what
    // the page said before.
    const step = (err as { code?: string })?.code
    const message =
      err instanceof CreationConnectionLostError
        ? t('createPage.connectionLost')
        : err instanceof Error && err.message
          ? err.message
          : t('createPage.errorCreating')
    $q.notify({
      type: 'negative',
      position: 'top',
      timeout: 0,
      multiLine: true,
      message: step ? t('createPage.errorAtStep', { step, message }) : message,
      actions: [{ label: t('common.close'), color: 'white' }],
    })
  } finally {
    stopWatching()
    stopWatchingOverrides()
    submitting.value = false
    creationId.value = null
    store.clearCreationProgress()
  }

  if (!created) return

  saveCreatePagePrefs(submittedPrefs)

  // Overrides belong to one mission. Keep only the choices edited since the POST.
  if (!disposed) {
    if (!permissionEditedWhileSubmitting)
      agentPermissionMode.value = deriveDefaultAgentPermissionMode(projectPath.value.trim(), selectedEngineId.value)
    const remaining = { ...workflowPolicy.value }
    for (const action of unchangedActions) delete remaining[action]
    workflowPolicy.value = remaining
  }

  if (!editedWhileSubmitting && !disposed) {
    workspaceName.value = ''
    description.value = ''
    creationAttachments.value = []
    manualTasks.value = []
    manualCriteria.value = []
    workspaceTags.value = []
    notionUrl.value = ''
    sentryUrl.value = ''
    useNotion.value = false
    useSentry.value = false
    launchGroup.value = false
    groupTickets.value = []
    groupInstructions.value = ''
    groupFromParentBranch.value = false
    groupStartWorking.value = true
    selectedTemplateId.value = null
    duplicatedFrom.value = null
    if (
      submittedDuplicate &&
      duplicateRequest.isCurrent(submittedDuplicate) &&
      route.query.from === lastDuplicateFrom.value
    ) {
      void router.replace({ query: { ...route.query, from: undefined } })
    }
    if (useExistingWorktree.value) {
      unlockPrCheckout()
      branch.value = settingsStore.getProjectByPath(projectPath.value)?.defaultSourceBranch || branches.value[0] || null
      skipSetupScript.value = false
    }
  }
  const workspaceId = created.id
  const setupFailed = created.status === 'error'
  // A failed setup script on the master cancels the sub-workspaces.
  const message =
    groupSize && created.status !== 'error'
      ? t('ticketGroup.created', { name: created.name || name, count: groupSize })
      : t('createPage.created', { name: created.name || name })
  $q.notify({
    type: setupFailed ? 'warning' : 'positive',
    position: 'top',
    message: setupFailed ? `${message} · ${t('tools.setupScriptFailed')}` : message,
    actions: [
      {
        label: t('common.open'),
        color: 'kobo-ink',
        handler: () => void navigateToWorkspaceTarget(router, { workspaceId }),
      },
    ],
  })
}

interface EnginePlan {
  engine: string
  name: string
  workingBranch: string
  model: string
  reasoningEffort: string
  agentPermissionMode: AgentPermissionMode
}

function randomToken(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Create a single workspace, streaming its own progress channel. */
async function createOneWorkspace(
  plan: EnginePlan,
  wsStoreForProgress: ReturnType<typeof useWebSocketStore>,
): Promise<Workspace> {
  // Subscribe BEFORE posting: the first progress beats are emitted while the
  // POST is still in flight, and an unsubscribed channel drops them silently.
  const newCreationId = `create-${randomToken()}`
  creationId.value = newCreationId
  store.clearCreationProgress()
  wsStoreForProgress.subscribeChannel(newCreationId)
  try {
    const payload = {
      name: plan.name,
      ...(showSprints.value ? { sprintId: sprintId.value } : {}),
      projectPath: projectPath.value.trim(),
      sourceBranch: branch.value as string,
      creationId: newCreationId,
      // Reuse-an-existing-worktree branch: skip generating a workingBranch
      // (backend ignores it when worktreePath is set). skipSetupScript is
      // resolved once, below, via `resolvedOverrides`.
      // Standard branch: keep the generated workingBranch as before.
      ...(useExistingWorktree.value && selectedWorktreePath.value
        ? { worktreePath: selectedWorktreePath.value, workingBranch: plan.workingBranch }
        : { workingBranch: plan.workingBranch }),
      engine: plan.engine,
      model: plan.model,
      reasoningEffort: plan.reasoningEffort,
      ...(useNotion.value && isValidNotionUrl.value ? { notionUrl: getEffectiveNotionUrl() } : {}),
      ...(useSentry.value && isValidSentryUrl.value ? { sentryUrl: sentryUrl.value.trim() } : {}),
      ...(lockedPrUrl.value ? { prUrl: lockedPrUrl.value } : {}),
      ...(showManualSections.value && manualTasks.value.length > 0 ? { tasks: manualTasks.value } : {}),
      ...(showManualSections.value && manualCriteria.value.length > 0
        ? { acceptanceCriteria: manualCriteria.value }
        : {}),
      // Preserve explicit false: PR imports skip setup when this field is absent.
      skipSetupScript: resolvedOverrides.value.skipSetupScript,
      ...(description.value.trim() ? { description: description.value.trim() } : {}),
      ...(workspaceTags.value.length > 0 ? { tags: workspaceTags.value } : {}),
      ...(groupActive.value
        ? {
            groupTickets: groupTickets.value,
            groupInstructions: groupInstructions.value.trim() || undefined,
            groupFromParentBranch: groupFromParentBranch.value,
            startWorking: groupStartWorking.value,
          }
        : {}),
      ...(effectiveAutoLoop.value
        ? {
            autoLoop: true,
            autoLoopSessionMode: autoLoopSessionMode.value,
            autoLoopFinalReview: autoLoopFinalReview.value,
            brainstormModel: brainstormModel.value,
            brainstormReasoningEffort: brainstormReasoningEffort.value,
          }
        : {}),
      // Resolved in exactly one place (utils/create-overrides) so what the page
      // displays and what the request carries can never drift apart.
      agentPermissionMode: plan.agentPermissionMode,
      workflowPolicy: workflowPolicy.value,
    }

    const workspace = await store.createWorkspace(payload, creationAttachments.value)

    if (settingsStore.global.audioWorkspaceCreatedNotifications) {
      playNotificationSound(
        settingsStore.global.audioWorkspaceCreatedSound,
        settingsStore.global.audioWorkspaceCreatedVolume,
      )
    }

    // The server appends a `-<HASH>` suffix when the requested branch / path
    // collides with an existing one. Surface that so the user knows why the
    // sidebar shows a slightly different branch name.
    if ((workspace as { _branchAdjusted?: boolean })._branchAdjusted) {
      $q.notify({
        type: 'info',
        message: t('createPage.branchAdjusted', { branch: workspace.workingBranch }),
        position: 'top',
        timeout: 6000,
      })
    }

    if ((workspace as { _sourceFallback?: boolean })._sourceFallback) {
      $q.notify({
        type: 'warning',
        message: t('createPage.localSourceFallback'),
        position: 'top',
        timeout: 6000,
      })
    }

    // Subscribe to receive WebSocket events for this workspace
    wsStoreForProgress.subscribe(workspace.id)
    return workspace
  } finally {
    wsStoreForProgress.unsubscribe(newCreationId)
  }
}
</script>

<style lang="scss" scoped>
.create-page {
  position: relative;
  min-height: 100%;
  padding: var(--kobo-space-3xl) var(--kobo-space-xl) var(--kobo-space-4xl);
  background: var(--kobo-bg);
}

.create-page__drawer-toggle {
  position: absolute;
  top: var(--kobo-space-md);
  left: var(--kobo-space-md);
  z-index: 1;
}

.create-page__progress {
  display: flex;
  align-items: center;
  gap: var(--kobo-space-sm);
  color: var(--kobo-text-2);
}

.create-page__progress-counter {
  font-family: var(--kobo-font-mono);
  color: var(--kobo-text-3);
}

.create-page__overrides {
  display: flex;
  flex-direction: column;
  gap: var(--kobo-space-xs);
  padding: var(--kobo-space-md);
  border: 1px solid var(--kobo-border-subtle);
  border-radius: var(--kobo-radius-sm);
  background: var(--kobo-surface-2);
}

.create-page__overrides-title {
  display: flex;
  align-items: center;
  gap: var(--kobo-space-xs);
  color: var(--kobo-text-2);
}

.create-page__overrides-item {
  color: var(--kobo-text-3);
}

.create-inner {
  width: 100%;
  max-width: 800px;
}

.create-title {
  margin: 0;
  font-size: 24px;
  line-height: 1.2;
  letter-spacing: -0.02em;
}

.create-sections {
  gap: var(--kobo-space-2xl);
}

.responsive-fields {
  row-gap: 16px;

  &--sm {
    row-gap: 8px;
  }
}

.create-section-card,
.create-actions-card {
  background: var(--kobo-surface);
  border-color: var(--kobo-border);
}
.create-section-card > :deep(.q-separator) { background: var(--kobo-border-subtle); }
.create-page :deep(.q-field--outlined .q-field__control::before) { border-color: var(--kobo-border-strong); }

.card-textarea-wrap {
  position: relative;
}

.create-textarea {
  :deep(.q-field__control) {
    min-height: 160px;
  }

  :deep(textarea) {
    min-height: 120px !important;
    line-height: 1.6;
    resize: vertical;
  }
}

.create-slash-popup {
  position: absolute;
  top: calc(100% + 4px);
  left: 12px;
  right: 12px;
  z-index: 20;
}

.source-panel {
  background: var(--kobo-surface-2);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.peek-card {
  color: var(--kobo-text-2);
  background: rgba(255, 255, 255, 0.025);
  border-color: rgba(255, 255, 255, 0.1);
  transition:
    background 0.15s ease,
    border-color 0.15s ease,
    transform 0.1s ease;

  &:hover {
    background: rgba(255, 255, 255, 0.06);
    border-color: rgba(129, 140, 248, 0.5);
  }

  &:active {
    transform: scale(0.99);
  }

  &--active {
    background: rgba(99, 102, 241, 0.14);
    border-color: var(--kobo-accent);
    box-shadow: inset 0 0 0 1px rgba(129, 140, 248, 0.35);

    .peek-card-icon {
      color: var(--kobo-text-2);
    }
  }
}

.peek-card-icon {
  flex-shrink: 0;
  color: var(--kobo-text-3);
}

.manual-expansion,
.advanced-options {
  overflow: hidden;
  background: var(--kobo-surface-2);
  border: 1px solid rgba(255, 255, 255, 0.1);

  :deep(.q-expansion-item__content) {
    background: var(--kobo-bg-deep);
  }
}

.manual-expansion {
  :deep(.q-chip) {
    max-width: 100%;
    height: auto;
    min-height: 32px;
  }

  :deep(.q-chip__content) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

.auto-loop-panel {
  gap: 16px;
  background: rgba(245, 158, 11, 0.06);
  border-top: 1px solid rgba(245, 158, 11, 0.22);
}

.auto-loop-session-toggle {
  :deep(.q-btn) {
    min-height: 32px;
    padding-top: 4px;
    padding-bottom: 4px;
  }
}

:deep(.agent-config-header) {
  min-height: 56px;
  padding-top: 6px;
  padding-bottom: 8px;
}

.agent-summary {
  row-gap: 4px;

  :deep(.q-chip) {
    margin: 0;
  }
}

.create-actions-card {
  position: sticky;
  bottom: var(--kobo-space-lg);
  z-index: 10;
  margin-top: var(--kobo-space-sm);
  box-shadow: none;
}

.voice-btn--recording {
  animation: voice-pulse 1.1s ease-in-out infinite;
}

@keyframes voice-pulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }

  50% {
    transform: scale(1.06);
    opacity: 0.86;
  }
}

.slide-enter-active,
.slide-leave-active {
  overflow: hidden;
  transition:
    max-height 0.2s ease,
    opacity 0.2s ease;
}

.slide-enter-from,
.slide-leave-to {
  max-height: 0;
  opacity: 0;
}

.slide-enter-to,
.slide-leave-from {
  max-height: 900px;
  opacity: 1;
}

@media (max-width: 599px) {
  .create-page {
    padding: 28px 12px 56px;
  }

  .create-title {
    font-size: 24px;
  }

  .create-actions-card {
    bottom: var(--kobo-space-sm);

    :deep(.q-card__section) {
      align-items: stretch;
    }
  }

  .create-actions {
    width: 100%;

    .q-btn:last-child {
      flex: 1;
    }
  }
}
</style>
