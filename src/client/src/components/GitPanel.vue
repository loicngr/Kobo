<template>
  <div class="git-panel q-px-sm q-py-md">
    <div class="row items-center justify-between q-mb-sm">
      <div class="text-caption text-uppercase text-weight-bold text-kobo-3" style="letter-spacing: 0.05em;">
        {{ $t('git.title') }}
      </div>
      <q-btn
        v-if="workspace"
        flat
        round
        dense
        size="xs"
        icon="refresh"
        color="kobo-3"
        :loading="loadingStats"
        :aria-label="$t('tooltip.refreshGitStats')"
        @click="handleRefreshAll"
      >
        <q-tooltip>{{ $t('tooltip.refreshGitStats') }}</q-tooltip>
      </q-btn>
    </div>

    <template v-if="workspace">
      <div v-if="gitStats && (loadingStats || statsReadOnly)" role="status" class="row items-center q-mb-sm text-caption text-kobo-3" data-testid="git-cache-status">
        <q-spinner v-if="loadingStats" size="14px" class="q-mr-xs" />
        {{ $t(loadingStats ? 'git.refreshingCached' : 'git.cachedReadOnly') }}
      </div>
      <div v-if="statsError" class="git-subcard git-subcard--error">
        <div class="git-subcard-title text-negative">{{ $t('git.statsFailed') }}</div>
        <div class="text-caption text-kobo-3">{{ statsError }}</div>
        <q-btn
          dense
          flat
          no-caps
          class="q-mt-xs"
          icon="refresh"
          :label="$t('common.retry')"
          @click="loadGitStats({ freshFetch: true })"
        />
        <q-btn
          v-if="canRenameBranch && !isArchived"
          dense
          flat
          no-caps
          class="q-mt-xs"
          icon="travel_explore"
          :loading="reconciling"
          :label="$t('checkout.findFolder')"
          @click="reconcile('adopt')"
        />
      </div>

      <!-- Only a first visit without cached values needs the full loader. -->
      <div v-if="loadingStats && !gitStats" class="row items-center justify-center q-py-xl">
        <q-spinner size="32px" color="primary" />
      </div>

      <fieldset v-else :key="workspace.id" :disabled="statsReadOnly" :aria-busy="loadingStats" class="git-content" data-testid="git-content"
        @click.capture="blockCachedAction" @keydown.enter.capture="blockCachedAction" @keydown.space.capture="blockCachedAction">
      <!-- Repository sub-card -->
      <div class="git-subcard">
        <div class="git-subcard-title">{{ $t('git.section.repository') }}</div>

        <!-- Repo name -->
        <div class="row items-center q-mb-xs">
          <q-icon name="folder" size="14px" color="kobo-3" class="q-mr-xs" />
          <span class="text-caption text-kobo-1">{{ repoName }}</span>
        </div>

        <!-- Branch -->
        <div class="row items-center q-mb-xs">
          <span
            style="width: 8px; height: 8px; border-radius: 50%; background-color: var(--kobo-success); display: inline-block;"
            class="q-mr-xs"
          />
          <span class="text-caption text-kobo-2" style="font-family: var(--kobo-font-mono); font-size: 11px;">
            {{ workspace.workingBranch }}
          </span>
        </div>

        <div v-if="branchMismatch" role="status" class="text-caption text-warning q-mb-xs" data-testid="branch-mismatch">
          <div>
            {{
              gitStats?.currentBranch
                ? $t('checkout.mismatch', { actual: gitStats.currentBranch })
                : $t('checkout.detached')
            }}
          </div>
          <q-btn
            v-if="gitStats?.currentBranch"
            dense flat no-caps size="sm" color="kobo-2"
            :disable="reconciling || isArchived"
            :label="$t('checkout.adopt', { branch: gitStats.currentBranch })"
            @click="reconcile('adopt')"
          />
          <q-btn
            dense flat no-caps size="sm" color="kobo-2"
            :disable="reconciling || isArchived"
            :label="$t('checkout.restore', { branch: workspace.workingBranch })"
            @click="reconcile('restore')"
          />
        </div>

        <!-- Source branch info — 1 line, no "from" prefix (section title is enough) -->
        <div class="text-caption text-kobo-3" style="font-size: 11px;">
          {{ workspace.sourceBranch }}
          <template v-if="gitStats">
            <span v-if="gitStats.commitCount > 0" class="cursor-pointer arrow-clickable" style="color: var(--kobo-success);" @click.stop="openDivergence('ahead')">
              · ↑{{ gitStats.commitCount }}
            </span>
            <span v-if="gitStats.behindCount > 0" class="cursor-pointer arrow-clickable" style="color: var(--kobo-danger);" @click.stop="openDivergence('behind')">
              · ↓{{ gitStats.behindCount }}
            </span>
            <q-tooltip v-if="gitStats.commitCount > 0 || gitStats.behindCount > 0">
              {{ $t('git.aheadBehindTooltip', { ahead: gitStats.commitCount, behind: gitStats.behindCount, source: workspace.sourceBranch }) }}
            </q-tooltip>
            ·
            <span v-if="gitStats.unpushedCount === -1">{{ $t('git.localOnly') }}</span>
            <span v-else-if="gitStats.unpushedCount === 0" style="color: var(--kobo-success);">{{ $t('git.pushed') }}</span>
            <span v-else style="color: var(--kobo-warning);">{{ $t('git.unpushed', { count: gitStats.unpushedCount }) }}</span>
          </template>
        </div>
      </div>

      <!-- Changes sub-card -->
      <div v-if="gitStats" class="git-subcard">
        <div class="git-subcard-title">{{ $t('git.section.changes') }}</div>

        <div class="row items-center" style="font-size: 11px; gap: 14px; flex-wrap: wrap;">
          <!-- Commits (clickable to expand) -->
          <div
            v-if="gitStats.commitCount > 0"
            class="row items-center commit-toggle cursor-pointer"
            @click="toggleCommits"
          >
            <q-icon name="commit" size="14px" color="kobo-3" class="q-mr-xs" />
            <span class="text-kobo-2">{{ $t('git.commits', { count: gitStats.commitCount }, gitStats.commitCount) }}</span>
            <q-spinner v-if="loadingCommits" size="12px" color="primary" class="q-ml-xs" />
            <q-icon v-else :name="showCommits ? 'expand_less' : 'expand_more'" size="14px" color="kobo-3" class="q-ml-xs" />
          </div>
          <div v-else class="row items-center">
            <q-icon name="commit" size="14px" color="kobo-3" class="q-mr-xs" />
            <span class="text-kobo-2">{{ $t('git.commits', { count: 0 }, 0) }}</span>
          </div>

          <!-- Files -->
          <div v-if="gitStats.filesChanged > 0" class="row items-center">
            <q-icon name="insert_drive_file" size="14px" color="kobo-3" class="q-mr-xs" />
            <span class="text-kobo-2">{{ gitStats.filesChanged }}</span>
            <span v-if="gitStats.insertions > 0" class="q-ml-xs" style="color: var(--kobo-success);">+{{ gitStats.insertions }}</span>
            <span v-if="gitStats.deletions > 0" class="q-ml-xs" style="color: var(--kobo-danger);">-{{ gitStats.deletions }}</span>
          </div>

          <!-- Working tree (only if dirty) -->
          <div
            v-if="gitStats.workingTree && (gitStats.workingTree.staged > 0 || gitStats.workingTree.modified > 0 || gitStats.workingTree.untracked > 0)"
            class="row items-center cursor-pointer"
            @click="toggleWorkingTreeFiles"
          >
            <q-icon name="edit_note" size="14px" color="kobo-3" class="q-mr-xs" />
            <span v-if="gitStats.workingTree.staged > 0" style="color: var(--kobo-success);">{{ gitStats.workingTree.staged }}s</span>
            <span v-if="gitStats.workingTree.modified > 0" class="q-ml-xs" style="color: var(--kobo-warning);">{{ gitStats.workingTree.modified }}m</span>
            <span v-if="gitStats.workingTree.untracked > 0" class="q-ml-xs text-kobo-3">{{ gitStats.workingTree.untracked }}u</span>
            <q-spinner v-if="loadingWorkingTreeFiles" size="12px" color="primary" class="q-ml-xs" />
            <q-icon v-else :name="showWorkingTreeFiles ? 'expand_less' : 'expand_more'" size="14px" color="kobo-3" class="q-ml-xs" />
            <q-tooltip>
              {{ $t('git.staged', { count: gitStats.workingTree.staged }) }} ·
              {{ $t('git.modified', { count: gitStats.workingTree.modified }) }} ·
              {{ $t('git.untracked', { count: gitStats.workingTree.untracked }) }}
            </q-tooltip>
          </div>
        </div>

        <!-- Commit list expand — kept inside the sub-card, below the stats row -->
        <div v-if="showCommits" class="commit-list q-mt-sm">
          <div v-if="commits.length > 0" class="row justify-end q-mb-xs">
            <q-btn
              flat
              dense
              no-caps
              size="sm"
              icon="difference"
              color="kobo-2"
              :label="$t('git.compareCommits')"
              @click="showCompareDialog = true"
            />
          </div>
          <div v-if="loadingCommits" class="text-caption text-kobo-3 q-pa-xs">
            <q-spinner size="xs" class="q-mr-xs" />{{ $t('git.commits.loading') }}
          </div>
          <div v-else-if="commits.length === 0" class="text-caption text-kobo-3 q-pa-xs">
            {{ $t('git.commits.empty') }}
          </div>
          <template v-else>
            <div
              v-for="commit in commits"
              :key="commit.sha"
              class="commit-item row no-wrap items-center cursor-pointer"
              @click="openCommitInForge(commit.sha)"
              role="link" tabindex="0" @keydown.enter="openCommitInForge(commit.sha)"
            >
              <q-icon
                :name="commit.isPushed ? 'cloud_done' : 'cloud_upload'"
                size="12px"
                :color="commit.isPushed ? 'kobo-3' : 'orange-5'"
                class="q-mr-xs commit-item-icon"
              />
              <span class="commit-sha text-kobo-2">{{ commit.shortSha }}</span>
              <span class="commit-subject text-kobo-2 ellipsis q-ml-sm">{{ commit.subject }}</span>
              <q-btn
                flat
                dense
                round
                size="xs"
                icon="difference"
                color="kobo-3"
                class="commit-diff-btn q-ml-xs"
                :aria-label="$t('git.commits.diffThisCommit')"
                @click.stop="openCommitDiff(`${commit.sha}^`, commit.sha)"
              >
                <q-tooltip anchor="top middle" self="bottom middle">{{ $t('git.commits.diffThisCommit') }}</q-tooltip>
              </q-btn>
              <q-tooltip anchor="top middle" self="bottom middle" class="commit-tooltip">
                <div class="text-caption">
                  <div><code>{{ commit.sha }}</code></div>
                  <div class="text-kobo-2 q-mt-xs">{{ commit.author }} · {{ formatCommitDate(commit.date) }}</div>
                  <div class="text-kobo-3 q-mt-xs" style="font-style: italic;">
                    {{ commit.isPushed ? $t('git.commits.pushed') : $t('git.commits.unpushed') }}
                    · {{ $t('git.commits.clickToAppend') }}
                  </div>
                </div>
              </q-tooltip>
            </div>
          </template>
        </div>

        <!-- Working-tree file list expand — kept inside the sub-card, below the commit list -->
        <div v-if="showWorkingTreeFiles" class="commit-list q-mt-sm">
          <div v-if="loadingWorkingTreeFiles" class="text-caption text-kobo-3 q-pa-xs">
            <q-spinner size="xs" class="q-mr-xs" />{{ $t('git.commits.loading') }}
          </div>
          <div v-else-if="workingTreeFiles.length === 0" class="text-caption text-kobo-3 q-pa-xs">
            {{ $t('git.workingTreeEmpty') }}
          </div>
          <template v-else>
            <div v-for="file in workingTreeFiles" :key="file.path" class="commit-item row no-wrap items-center">
              <span v-if="file.staged" style="color: var(--kobo-success);" class="q-mr-xs">s<q-tooltip>{{ $t('git.fileStaged') }}</q-tooltip></span>
              <span v-if="file.modified" style="color: var(--kobo-warning);" class="q-mr-xs">m<q-tooltip>{{ $t('git.fileModified') }}</q-tooltip></span>
              <span v-if="file.untracked" class="text-kobo-3 q-mr-xs">u<q-tooltip>{{ $t('git.fileUntracked') }}</q-tooltip></span>
              <span class="commit-subject text-kobo-2 ellipsis" style="font-family: var(--kobo-font-mono);">{{ file.path }}</span>
            </div>
          </template>
        </div>
      </div>

      <!-- Actions sub-card — placed BEFORE Pull request per UX request. -->
      <div v-if="workspace && gitStats" class="git-subcard" data-tour="git-actions">
        <div class="git-subcard-title">{{ $t('git.section.actions') }}</div>

        <!-- View the existing PR/MR, or create one when none is open.
             Hidden entirely when no supported forge is detected. -->
        <template v-if="forge.id !== 'none'">
          <q-btn
            v-if="gitStats?.prUrl && gitStats.prState === 'OPEN'"
            no-caps outline dense size="sm"
            color="kobo-2"
            icon="open_in_new"
            :label="$t('git.viewRequest', { request: forge.capabilities.requestTermShort })"
            class="full-width q-mb-xs git-btn"
            @click="viewPr"
          />
          <ActionAvailability v-else :reason="openPrBlocker">
          <q-btn
            no-caps outline dense size="sm"
            color="kobo-2"
            icon="open_in_new"
            :label="$t('git.createRequest', { request: forge.capabilities.requestTermShort })"
            class="full-width q-mb-xs git-btn"
            :loading="openingPr"
            :disable="!!openPrBlocker"
            @click="handleOpenPr"
          >
            <q-tooltip v-if="!canOpenPr && createPrDisabledReason">{{ createPrDisabledReason }}</q-tooltip>
          </q-btn>
          </ActionAvailability>
        </template>

        <q-btn
          v-if="mergingRequest ? !mergingAsAdmin : canMergeRequest"
          no-caps
          outline
          dense
          size="sm"
          color="kobo-2"
          icon="merge"
          :label="$t('git.mergeRequest', { request: forge.capabilities.requestTermShort })"
          class="full-width q-mb-xs git-btn"
          :loading="mergingRequest"
          :disable="isArchived"
          @click="handleMergeRequest()"
        />

        <q-btn
          v-if="mergingRequest ? mergingAsAdmin : canBypassMerge"
          outline dense no-caps size="sm" color="kobo-danger" icon="policy"
          :label="$t('git.mergeBypassRequirements')"
          class="full-width q-mb-xs git-btn"
          :loading="mergingRequest"
          :disable="isArchived || mergingRequest"
          data-testid="merge-bypass"
          @click="handleMergeRequest(true)"
        />

        <q-btn
          v-if="hasUncommittedChanges"
          no-caps
          outline
          dense
          size="sm"
          color="kobo-2"
          icon="commit"
          :label="$t('git.commitChanges')"
          class="full-width q-mb-xs git-btn"
          :disable="isArchived"
          @click="showCommitDialog = true"
        />

        <ActionAvailability :reason="lifecycleBlocker" />

        <!-- Secondary row: Sync dropdown + Push + Diff Review + overflow.
             Each action lives in its own `col` so the four share space evenly
             without overlap; the overflow icon stays at natural width via `col-auto`. -->
        <div class="row no-wrap items-stretch q-gutter-xs">
          <div v-if="gitStats" class="col">
            <ActionAvailability :reason="syncBlocker">
            <q-btn-dropdown
              :key="String(statsReadOnly)"
              split dense no-caps size="sm" outline color="kobo-2"
              icon="sync"
              :label="syncLabel"
              class="full-width git-btn"
              :loading="pulling || rebasing || merging || fetching"
              :disable="statsReadOnly || !!syncBlocker"
              @click="handleSyncPrimary"
            >
              <q-list dark dense style="min-width: 140px;">
                <ActionAvailability :reason="pullBlocker">
<q-item
                  clickable v-close-popup
                  :disable="!!pullBlocker"
                  @click="handlePull"
                >
                  <q-item-section avatar style="min-width: 28px;">
                    <q-icon name="download" size="16px" color="kobo-2" />
                  </q-item-section>
                  <q-item-section>{{ $t('git.pull') }}</q-item-section>
                  <q-tooltip v-if="gitStats.unpushedCount === -1">{{ $t('git.pullNoUpstream') }}</q-tooltip>
                </q-item>
                </ActionAvailability>
                <ActionAvailability :reason="syncBlocker">
<q-item clickable v-close-popup :disable="!!syncBlocker" @click="handleRebase">
                  <q-item-section avatar style="min-width: 28px;">
                    <q-icon name="replay" size="16px" color="orange-4" />
                  </q-item-section>
                  <q-item-section>{{ $t('git.rebase') }}</q-item-section>
                </q-item>
                </ActionAvailability>
                <ActionAvailability :reason="syncBlocker">
<q-item clickable v-close-popup :disable="!!syncBlocker" @click="handleMerge">
                  <q-item-section avatar style="min-width: 28px;">
                    <q-icon name="merge" size="16px" color="kobo-2" />
                  </q-item-section>
                  <q-item-section>{{ $t('git.merge') }}</q-item-section>
                </q-item>
                </ActionAvailability>
                <ActionAvailability :reason="syncBlocker">
<q-item clickable v-close-popup :disable="!!syncBlocker" @click="handleFetchAll">
                  <q-item-section avatar style="min-width: 28px;">
                    <q-icon name="cloud_download" size="16px" color="kobo-2" />
                  </q-item-section>
                  <q-item-section>{{ $t('git.fetch') }}</q-item-section>
                </q-item>
                </ActionAvailability>
              </q-list>
            </q-btn-dropdown>
            </ActionAvailability>
          </div>

          <div v-if="gitStats?.unpushedCount !== 0" class="col">
            <ActionAvailability :reason="pushBlocker">
              <div class="row no-wrap items-stretch">
                <q-btn
                  dense no-caps size="sm" outline color="kobo-2"
                  icon="upload"
                  :label="$t('git.push')"
                  class="col git-btn"
                  :loading="pushing"
                  :disable="!!pushBlocker"
                  @click="handlePush"
                >
                  <q-tooltip anchor="bottom middle" self="top middle" :delay="400">{{ pushBlockedTooltip ?? $t('git.push') }}</q-tooltip>
                </q-btn>
                <q-btn
                  dense size="sm" outline color="kobo-warning"
                  icon="keyboard_double_arrow_up"
                  class="col-auto git-btn q-ml-xs"
                  :aria-label="$t('git.forcePush')"
                  :disable="!!pushBlocker"
                  @click="handleForcePush"
                >
                  <q-tooltip anchor="bottom middle" self="top middle" :delay="400">{{ pushBlockedTooltip ?? $t('git.forcePush') }}</q-tooltip>
                </q-btn>
              </div>
            </ActionAvailability>
          </div>

          <div class="col">
            <q-btn
              dense no-caps size="sm" outline color="kobo-2"
              icon="rate_review"
              :label="$t('git.diffReview')"
              class="full-width git-btn"
              :disable="!workspace"
              @click="openDiff(true)"
            >
              <q-tooltip anchor="bottom middle" self="top middle" :delay="400">{{ $t('git.diffReviewTooltip') }}</q-tooltip>
            </q-btn>
          </div>

          <div v-if="hasOverflowActions" class="col-auto">
            <q-btn
              dense flat size="sm" color="kobo-2"
              icon="more_horiz"
              class="git-btn"
              :aria-label="$t('workspacePage.moreActions')"
              aria-haspopup="true"
            >
              <q-menu v-if="!statsReadOnly">
                <q-list dark dense style="min-width: 160px;">
                  <q-item
                    v-if="canRenameBranch"
                    clickable v-close-popup
                    :disable="isArchived"
                    @click="openCheckout('switch')"
                  >
                    <q-item-section avatar style="min-width: 28px;">
                      <q-icon name="call_split" size="16px" color="kobo-2" />
                    </q-item-section>
                    <q-item-section>{{ $t('checkout.switch.title') }}</q-item-section>
                  </q-item>
                  <q-item
                    v-if="canRenameBranch"
                    clickable v-close-popup
                    :disable="isArchived"
                    @click="openCheckout('rename')"
                  >
                    <q-item-section avatar style="min-width: 28px;">
                      <q-icon name="edit" size="16px" color="kobo-2" />
                    </q-item-section>
                    <q-item-section>{{ $t('git.renameBranch') }}</q-item-section>
                  </q-item>
                  <q-item
                    v-if="canRenameBranch"
                    clickable v-close-popup
                    :disable="isArchived"
                    @click="openCheckout('move')"
                  >
                    <q-item-section avatar style="min-width: 28px;">
                      <q-icon name="drive_file_move" size="16px" color="kobo-2" />
                    </q-item-section>
                    <q-item-section>{{ $t('checkout.move.title') }}</q-item-section>
                  </q-item>
                  <q-item
                    v-if="gitStats?.prUrl && gitStats.prState === 'OPEN'"
                    clickable v-close-popup
                    :disable="changingBase || isArchived"
                    @click="handleChangePrBase"
                  >
                    <q-item-section avatar style="min-width: 28px;">
                      <q-icon name="swap_horiz" size="16px" color="kobo-2" />
                    </q-item-section>
                    <q-item-section>{{ $t('git.changeRequestBase', { request: forge.capabilities.requestTermShort }) }}</q-item-section>
                  </q-item>
                  <q-item
                    v-if="changeSourceBranchEnabled"
                    clickable v-close-popup
                    :disable="changingSource || isArchived"
                    @click="handleChangeSourceBranch"
                  >
                    <q-item-section avatar style="min-width: 28px;">
                      <q-icon name="alt_route" size="16px" color="kobo-2" />
                    </q-item-section>
                    <q-item-section>{{ $t('git.changeSourceBranch') }}</q-item-section>
                  </q-item>
                  <q-item
                    v-if="gitStats?.unpushedCount === 0"
                    clickable
                    v-close-popup
                    :disable="!!pushBlocker"
                    @click="handleForcePush"
                  >
                    <q-tooltip v-if="pushBlockedTooltip">{{ pushBlockedTooltip }}</q-tooltip>
                    <q-item-section avatar style="min-width: 28px;">
                      <q-icon name="upload" size="16px" color="orange-6" />
                    </q-item-section>
                    <q-item-section>{{ $t('git.forcePush') }}</q-item-section>
                  </q-item>
                </q-list>
              </q-menu>
              <q-tooltip>{{ $t('workspacePage.moreActions') }}</q-tooltip>
            </q-btn>
          </div>
        </div>
      </div>

      <!-- Pull request sub-card — placed AFTER Actions per UX request. -->
      <div v-if="prSnapshot && prSnapshot.state === 'OPEN'" class="git-subcard" data-tour="git-pr-panel">
        <div class="git-subcard-title">{{ $t('git.section.pullRequest') }}</div>
        <PrPanel :snapshot="prSnapshot" :workspace-id="workspace.id" />
      </div>
      </fieldset>
    </template>

    <div v-else class="text-caption text-kobo-3">
      {{ $t('common.selectWorkspace') }}
    </div>

    <q-dialog v-model="showCommitDialog" persistent>
      <q-card dark style="min-width: 420px; max-width: 600px;">
        <q-card-section>
          <div class="text-subtitle1">
            <q-icon name="commit" color="green-5" class="q-mr-xs" />
            {{ $t('git.commitDialogTitle') }}
          </div>
          <div class="text-caption text-kobo-3 q-mt-xs">{{ $t('git.commitDialogDescription') }}</div>
        </q-card-section>
        <q-card-section class="q-pt-none">
          <q-input
            v-model="commitMessage"
            dark
            dense
            autofocus
            :label="$t('git.commitMessage')"
            :disable="committingDirect || committingWithAgent"
            @keyup.enter="commitChangesDirectly"
          />
        </q-card-section>
        <q-card-actions align="right">
          <q-btn
            flat
            no-caps
            :label="$t('common.cancel')"
            color="kobo-2"
            :disable="committingDirect || committingWithAgent"
            @click="showCommitDialog = false"
          />
          <q-btn
            flat
            no-caps
            icon="smart_toy"
            color="primary"
            :label="$t('git.commitWithAgent')"
            :loading="committingWithAgent"
            :disable="committingDirect"
            @click="commitWithAgent"
          />
          <q-btn
            unelevated
            no-caps
            icon="commit"
            color="green-7"
            :label="$t('git.commitManual')"
            :loading="committingDirect"
            :disable="!commitMessage.trim() || committingWithAgent"
            @click="commitChangesDirectly"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- Merge / rebase conflict resolution dialog -->
    <q-dialog v-model="conflictDialog" persistent>
      <q-card dark style="min-width: 420px; max-width: 600px;">
        <q-card-section>
          <div class="text-subtitle1 text-warning">
            <q-icon name="warning" class="q-mr-xs" />
            {{ conflictFiles.length === 0 ? $t('git.operationPausedTitle') : conflictOperation === 'merge' ? $t('git.conflictTitleMerge') : $t('git.conflictTitleRebase') }}
          </div>
          <div class="text-caption text-kobo-3 q-mt-xs">
            {{ conflictFiles.length === 0 ? $t('git.operationPausedSubtitle') : $t('git.conflictSubtitle', { count: conflictFiles.length }) }}
          </div>
        </q-card-section>
        <q-card-section v-if="conflictFiles.length > 0" class="q-pt-none">
          <q-list dense dark>
            <q-item v-for="f in conflictFiles" :key="f">
              <q-item-section side><q-icon name="insert_drive_file" size="xs" /></q-item-section>
              <q-item-section>
                <div class="text-caption text-mono">{{ f }}</div>
              </q-item-section>
            </q-item>
          </q-list>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn
            flat
            no-caps
            :label="$t('common.cancel')"
            color="kobo-2"
            :disable="conflictAborting || conflictResolving || conflictContinuing"
            @click="conflictDialog = false"
          />
          <q-btn
            flat
            no-caps
            color="red-4"
            icon="undo"
            :label="$t('git.conflictAbort')"
            :loading="conflictAborting"
            :disable="conflictResolving || conflictContinuing"
            @click="abortGitOperation"
          />
          <q-btn
            v-if="conflictFiles.length === 0"
            unelevated
            no-caps
            color="primary"
            icon="play_arrow"
            :label="$t('git.conflictContinue')"
            :loading="conflictContinuing"
            :disable="conflictAborting"
            @click="continueGitOperation"
          />
          <q-btn
            v-if="conflictFiles.length > 0"
            unelevated
            no-caps
            color="primary"
            icon="smart_toy"
            :label="$t('git.conflictResolveWithAgent')"
            :loading="conflictResolving"
            :disable="conflictAborting"
            @click="resolveWithAgent"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- Dirty-worktree recovery dialog -->
    <q-dialog v-model="dirtyDialog" persistent>
      <q-card dark style="min-width: 420px; max-width: 600px;">
        <q-card-section>
          <div class="text-subtitle1 text-warning">
            <q-icon name="warning" class="q-mr-xs" />
            {{ dirtyOperation === 'merge'
              ? $t('git.dirtyTitleMerge')
              : dirtyOperation === 'pull'
                ? $t('git.dirtyTitlePull')
                : $t('git.dirtyTitleRebase') }}
          </div>
          <div class="text-caption text-kobo-3 q-mt-xs">
            {{ $t('git.dirtySubtitle', {
              modified: dirtyStatus?.modified ?? 0,
              staged: dirtyStatus?.staged ?? 0,
              untracked: dirtyStatus?.untracked ?? 0,
            }) }}
          </div>
        </q-card-section>
        <q-card-section v-if="dirtyCommitMode" class="q-pt-none">
          <q-input
            v-model="dirtyCommitMessage"
            dark
            dense
            autofocus
            :placeholder="$t('git.dirtyCommitPlaceholder')"
            :disable="dirtyBusy"
            @keyup.enter="dirtyCommit"
          />
        </q-card-section>
        <q-card-actions align="right">
          <q-btn
            flat
            no-caps
            :label="$t('common.cancel')"
            color="kobo-2"
            :disable="dirtyBusy"
            @click="dirtyDialog = false"
          />
          <q-btn
            flat
            no-caps
            color="red-4"
            icon="delete_forever"
            :label="$t('git.dirtyDiscard')"
            :loading="dirtyBusy"
            :disable="dirtyBusy"
            @click="dirtyDiscard"
          />
          <template v-if="dirtyCommitMode">
            <q-btn
              unelevated
              no-caps
              color="kobo-3"
              icon="check"
              :label="$t('git.dirtyCommitConfirm')"
              :loading="dirtyBusy"
              :disable="!dirtyCommitMessage.trim()"
              @click="dirtyCommit"
            />
          </template>
          <template v-else>
            <q-btn
              flat
              no-caps
              color="kobo-2"
              icon="edit"
              :label="$t('git.dirtyCommit')"
              :disable="dirtyBusy"
              @click="dirtyCommitMode = true"
            />
            <q-btn
              unelevated
              no-caps
              color="primary"
              icon="inventory_2"
              :label="$t('git.dirtyStash')"
              :disable="dirtyBusy"
              @click="dirtyStash"
            />
          </template>
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- Change-source-branch error with abort option. Opens when the server
         reports an `ongoingOperation` after a failed change (typically a
         custom script that crashed mid-cherry-pick). -->
    <q-dialog v-model="sourceChangeErrorDialog" persistent>
      <q-card dark style="min-width: 420px; max-width: 600px;">
        <q-card-section>
          <div class="text-subtitle1 text-negative">
            <q-icon name="error" class="q-mr-xs" />
            {{ $t('git.changeSourceBranchErrorTitle') }}
          </div>
          <div class="text-caption text-kobo-3 q-mt-xs">
            {{ $t('git.changeSourceBranchErrorOngoing', { op: sourceChangeErrorOperation }) }}
          </div>
        </q-card-section>
        <q-card-section class="q-pt-none">
          <div class="text-body2 text-kobo-1" style="white-space: pre-wrap; word-break: break-word;">
            {{ sourceChangeErrorMessage }}
          </div>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn
            flat
            no-caps
            :label="$t('common.close')"
            color="kobo-2"
            :disable="sourceChangeAborting"
            @click="sourceChangeErrorDialog = false"
          />
          <q-btn
            unelevated
            no-caps
            color="red-5"
            icon="undo"
            :label="$t('git.changeSourceBranchErrorAbort')"
            :loading="sourceChangeAborting"
            @click="abortSourceChange"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- Raw git output — readable, selectable, and it stays until dismissed.
         Same shape as sourceChangeErrorDialog, generalised to every git call. -->
    <q-dialog v-model="gitOutputDialog">
      <q-card dark style="min-width: 480px; max-width: 760px;">
        <q-card-section>
          <div class="text-subtitle1 text-negative">
            <q-icon name="error" class="q-mr-xs" />
            {{ $t('git.outputDialogTitle') }}
          </div>
        </q-card-section>
        <q-card-section class="q-pt-none" style="max-height: 50vh; overflow: auto;">
          <div class="text-body2 text-kobo-1 git-output-pre">{{ gitOutputText }}</div>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat no-caps :label="$t('common.copy')" color="kobo-2" @click="copyGitOutput" />
          <q-btn flat no-caps :label="$t('common.close')" color="kobo-2" @click="gitOutputDialog = false" />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <!-- Diff viewer dialog (fullscreen). `diffInitialReview` selects which
         mode the viewer opens in — set to true by the "Changes" button. -->
    <!-- `persistent` : Échap et le clic sur le fond ne doivent plus détruire
         un tampon d'édition non enregistré. DiffViewer réimplémente Échap
         lui-même, en le faisant passer par sa garde. -->
    <q-dialog v-model="showDiff" maximized persistent>
      <DiffViewer
        v-if="workspace"
        ref="diffViewerRef"
        :key="workspace.id"
        :workspace-id="workspace.id"
        :initial-review-mode="diffInitialReview"
        :compare-from="compareFrom"
        :compare-to="compareTo"
        @close="showDiff = false"
        @send-to-chat="onSendToChat"
      />
    </q-dialog>

    <WorkspaceCheckoutDialog
      v-if="workspace"
      v-model="checkoutOpen"
      :mode="checkoutMode"
      :workspace="workspace"
      @done="loadGitStats()"
    />

    <CompareCommitsDialog
      v-if="workspace"
      v-model="showCompareDialog"
      :commits="commits"
      :source-branch="workspace.sourceBranch"
      @compare="onCompareConfirmed"
    />

    <BranchDivergenceDialog
      v-if="workspace && gitStats"
      v-model="divergenceDialogOpen"
      :workspace-id="workspace.id"
      :initial-tab="divergenceInitialTab"
      :ahead-count="gitStats.commitCount"
      :behind-count="gitStats.behindCount"
      :source-branch="workspace.sourceBranch"
      :working-branch="workspace.workingBranch"
    />
  </div>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import ActionAvailability from 'src/components/ActionAvailability.vue'
import { getActionBlocker } from 'src/utils/action-blocker'
import { apiFetchResponse, apiFetchResponseForStatus, apiResponseError } from 'src/utils/api'
import { defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import { isMergeMethod } from '../../../shared/forge-merge'
import { useWorkingTreeFiles } from '../composables/use-working-tree-files'

const DiffViewer = defineAsyncComponent(() => import('./DiffViewer.vue'))

import BranchDivergenceDialog from 'src/components/BranchDivergenceDialog.vue'
import PrPanel from 'src/components/PrPanel.vue'
import { useTours } from 'src/composables/use-tours'
import { useSettingsStore } from 'src/stores/settings'
import type { BranchCommit, ForgeInfo, GitStats, Workspace } from 'src/stores/workspace'
import { type PushResult, useWorkspaceStore, WorkspaceActionError } from 'src/stores/workspace'
import { checkoutErrorMessage } from 'src/utils/checkout-error'
import { copyToClipboard } from 'src/utils/clipboard'
import { needsScrollableOutput } from 'src/utils/git-output'
import { pushFailureNotification } from 'src/utils/git-push-error'
import { DEFAULT_TOAST_TIMEOUT_MS } from 'src/utils/notification-timeout'
import { notifyRetryableError } from 'src/utils/notifications'
import { computed, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CompareCommitsDialog from './CompareCommitsDialog.vue'
import WorkspaceCheckoutDialog from './WorkspaceCheckoutDialog.vue'

const props = defineProps<{
  workspace: Workspace | null
}>()

const { t } = useI18n()
const $q = useQuasar()
const store = useWorkspaceStore()
const settingsStore = useSettingsStore()

const isArchived = computed<boolean>(() => Boolean(props.workspace?.archivedAt))

/** The change-source-branch action is hidden unless a script is configured
 *  (per-project override or global default). Empty script = feature off. */
const changeSourceBranchEnabled = computed<boolean>(() => {
  if (!props.workspace) return false
  const project = settingsStore.getProjectByPath(props.workspace.projectPath)
  const effective =
    (project?.changeSourceBranchScript ?? '').trim() || (settingsStore.global.changeSourceBranchScript ?? '').trim()
  return effective.length > 0
})

const pushing = ref(false)
const deletingRemoteBranch = ref(false)
const pulling = ref(false)
const rebasing = ref(false)
const merging = ref(false)
const fetching = ref(false)
const openingPr = ref(false)
const changingBase = ref(false)
const mergingRequest = ref(false)
const mergingAsAdmin = ref(false)
let panelUnmounted = false
const showDiff = ref(false)
// Exposed API surface of DiffViewer (see its `defineExpose`). Typed loosely
// rather than via `InstanceType<typeof DiffViewer>` because DiffViewer is
// wrapped in `defineAsyncComponent`, whose instance type doesn't resolve to
// the underlying component's exposed members.
const diffViewerRef = ref<{ requestClose: () => void } | null>(null)
const showCommitDialog = ref(false)
const commitMessage = ref('')
const committingDirect = ref(false)
const committingWithAgent = ref(false)
// Whether to open the DiffViewer directly in Review mode. Set by the "Diff v2"
// button; the regular "Diff" button keeps the user's persisted preference.
const diffInitialReview = ref(false)
const showCompareDialog = ref(false)
const compareFrom = ref<string | undefined>(undefined)
const compareTo = ref<string | undefined>(undefined)

function openDiff(asReview: boolean) {
  compareFrom.value = undefined
  compareTo.value = undefined
  diffInitialReview.value = asReview
  showDiff.value = true
}

/**
 * Tool cards in the activity feed request a concrete file through this event.
 * Opening the right drawer alone is not enough: DiffViewer lives in this
 * dialog and is only mounted after `showDiff` becomes true. The file path is
 * kept by pending-diff-open until DiffViewer consumes it at mount time.
 */
function onSelectDiff(event: Event) {
  const detail = (event as CustomEvent<{ workspaceId?: string; path?: string }>).detail
  if (detail?.workspaceId !== props.workspace?.id || !detail.path) return
  compareFrom.value = undefined
  compareTo.value = undefined
  diffInitialReview.value = false
  showDiff.value = true
}

/** Open the DiffViewer in read-only commits mode for an explicit ref range. */
function openCommitDiff(from: string, to: string) {
  compareFrom.value = from
  compareTo.value = to
  diffInitialReview.value = false
  showDiff.value = true
}

function onCompareConfirmed(payload: { from: string; to: string }) {
  openCommitDiff(payload.from, payload.to)
}

// Commit list expand state + cache per workspace
const showCommits = ref(false)
const loadingCommits = ref(false)
const commits = ref<BranchCommit[]>([])

async function fetchCommits() {
  if (!props.workspace) return
  loadingCommits.value = true
  try {
    const res = await apiFetchResponse(`/api/workspaces/${props.workspace.id}/commits?limit=50`, {
      cache: 'no-store',
    })
    if (!res.ok) throw await apiResponseError(res)
    const body = (await res.json()) as { commits: BranchCommit[] }
    commits.value = body.commits
  } catch (err) {
    console.error('[GitPanel] fetchCommits failed:', err)
    commits.value = []
  } finally {
    loadingCommits.value = false
  }
}

async function toggleCommits() {
  showCommits.value = !showCommits.value
  if (!showCommits.value) return
  // Flip the loader on synchronously — fetchCommits() is async, so without
  // this the header loader + expanded list would both flicker the empty
  // state for one tick before the network round-trip sets loadingCommits.
  loadingCommits.value = true
  // Fetch on every expand (cheap, git state may have changed since last time).
  await fetchCommits()
}

function openCommitInForge(sha: string) {
  if (!props.workspace) return
  window.open(
    `/api/workspaces/${encodeURIComponent(props.workspace.id)}/commits/${sha}/open`,
    '_blank',
    'noopener,noreferrer',
  )
}

function formatCommitDate(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

// Conflict state for the shared merge/rebase/cherry-pick resolution dialog
const conflictDialog = ref(false)
const conflictOperation = ref<'merge' | 'rebase' | 'cherry-pick' | null>(null)
const conflictFiles = ref<string[]>([])
// A paused merge / rebase / cherry-pick leaves the worktree mid-operation:
// pushing would publish a half-applied branch, so the server refuses with a
// 409 and the buttons stay disabled until the operation is finished or
// aborted. While a conflict / source-change dialogue is open it owns the
// lock: the stats may predate the operation and still say `null`. Otherwise
// the git-stats poll is the source of truth, since it also sees an operation
// the agent started or finished on its own.
const ongoingOperation = computed(() =>
  conflictDialog.value || sourceChangeErrorDialog.value
    ? conflictOperation.value
    : (gitStats.value?.ongoingOperation ?? null),
)
const pushBlockedTooltip = computed(() =>
  ongoingOperation.value ? t('git.pushBlockedByOperation', { operation: ongoingOperation.value }) : null,
)
const conflictAborting = ref(false)
const conflictResolving = ref(false)
const conflictContinuing = ref(false)

// Dirty-worktree recovery dialog (rebase/merge refused by uncommitted changes)
const dirtyDialog = ref(false)
const dirtyOperation = ref<'rebase' | 'merge' | 'pull' | null>(null)
const dirtyStatus = ref<{ staged: number; modified: number; untracked: number } | null>(null)
const dirtyBusy = ref(false)
const dirtyCommitMode = ref(false)
const dirtyCommitMessage = ref('')

// Dialog opened when /change-source-branch fails with a partial git state
// (custom script crashed mid-cherry-pick / mid-rebase). The "Abort" button
// runs `/git/abort` to clean up and leaves the user back in a sane state.
const sourceChangeErrorDialog = ref(false)
const sourceChangeErrorMessage = ref('')
const sourceChangeErrorOperation = ref<'cherry-pick' | 'merge' | 'rebase' | null>(null)
const sourceChangeAborting = ref(false)

function openSourceChangeErrorDialog(msg: string, op: 'cherry-pick' | 'merge' | 'rebase') {
  sourceChangeErrorMessage.value = msg
  sourceChangeErrorOperation.value = op
  // The worktree is paused in `op`: lock the push buttons like a conflict does.
  conflictOperation.value = op
  sourceChangeErrorDialog.value = true
  loadGitStats()
}

async function abortSourceChange() {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  sourceChangeAborting.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/abort`, { method: 'POST' })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error ?? t('git.abortFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.conflictAborted'), position: 'top' })
    sourceChangeErrorDialog.value = false
    conflictOperation.value = null
    loadGitStats()
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.abortFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    sourceChangeAborting.value = false
  }
}

/**
 * "Add to chat" from a Monaco selection. The selected snippet is captured
 * into the chat draft unconditionally — it must never be lost — but closing
 * the dialog itself goes through DiffViewer's own `requestClose()` guard, so
 * a dirty (unsaved) file still prompts before the diff viewer disappears.
 * Falls back to a direct close only if the ref isn't populated yet (should
 * not happen: DiffViewer must be mounted for this handler to fire at all).
 */
function onSendToChat(text: string) {
  store.chatDraft = text
  if (diffViewerRef.value) {
    diffViewerRef.value.requestClose()
  } else {
    showDiff.value = false
  }
}
const gitStats = ref<GitStats | null>(null)
const { showWorkingTreeFiles, loadingWorkingTreeFiles, workingTreeFiles, toggleWorkingTreeFiles } = useWorkingTreeFiles(
  () => props.workspace?.id,
  () => gitStats.value?.workingTree,
)
const loadingStats = ref(false)
const checkoutOpen = ref(false)
const statsError = ref<string | null>(null)
const statsReadOnly = computed(() => statsError.value !== null)

function blockCachedAction(event: Event) {
  if (!statsReadOnly.value) return
  event.preventDefault()
  event.stopPropagation()
}

// Raw git output — readable, selectable, and it stays until dismissed. A
// merge conflict or a rejected pre-push hook is twenty lines the user needs
// to read and copy, not a six-second toast.
const gitOutputDialog = ref(false)
const gitOutputText = ref('')

/**
 * Route a git failure to the right surface: a toast for a one-liner, a
 * scrollable dialog for real git output. Both always offer a retry.
 */
function reportGitFailure(message: string, retry: () => void) {
  if (needsScrollableOutput(message)) {
    gitOutputText.value = message
    gitOutputDialog.value = true
    return
  }
  notifyRetryableError(message, {
    retryLabel: t('common.retry'),
    onRetry: retry,
    detailsLabel: t('common.details'),
    onDetails: () => {
      gitOutputText.value = message
      gitOutputDialog.value = true
    },
    dismissLabel: t('common.dismiss'),
  })
}

function copyGitOutput() {
  void copyToClipboard($q, t, gitOutputText.value)
}

const repoName = computed(() => {
  if (!props.workspace?.projectPath) return '-'
  const parts = props.workspace.projectPath.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || parts[parts.length - 2] || '-'
})

const prSnapshot = computed(() => {
  const id = props.workspace?.id
  if (!id) return undefined
  return store.prSnapshots[id]
})

const { scheduleAutoRun } = useTours()
// The PR tour only makes sense once an open PR panel is on screen: re-armed when
// the selection or the PR state changes, and when the keep-alive tab comes back
// (onActivated also covers the first mount, hence no `immediate` here).
watch([() => store.selectedWorkspaceId, () => prSnapshot.value?.state === 'OPEN'], ([, open]) => {
  if (open) scheduleAutoRun('git-pr')
})
onActivated(() => {
  if (prSnapshot.value?.state === 'OPEN') scheduleAutoRun('git-pr')
})

/** Fallback when the backend hasn't returned a forge block yet (old cached response). */
const FORGE_FALLBACK: ForgeInfo = {
  id: 'none',
  capabilities: {
    canCreatePr: false,
    canChangePrBase: false,
    canMergeRequest: false,
    canDeleteRemoteBranch: false,
    requestTermShort: 'PR',
  },
  availability: { available: false },
}

/** Derived forge info — uses the backend response when available, falls back to none. */
const forge = computed<ForgeInfo>(() => gitStats.value?.forge ?? FORGE_FALLBACK)

/** CLI name used in tooltip messages ('gh' for GitHub, 'glab' for GitLab). */
const forgeCli = computed(() => {
  if (forge.value.id === 'gitlab') return 'glab'
  if (forge.value.id === 'bitbucket-community') return 'bkt'
  return 'gh'
})

// Gate the "Create PR" button: the branch must exist on the remote, otherwise
// `gh pr create` fails downstream. Once it's pushed, let the user open a PR
// even if the commit count is zero — the server will surface a clear error.
const canOpenPr = computed(() => {
  if (!gitStats.value) return false
  if (forge.value.id === 'none') return false
  if (!forge.value.availability.available) return false
  if (gitStats.value.unpushedCount === -1) return false
  return true
})

const canMergeRequest = computed(
  () =>
    !!(
      gitStats.value?.prUrl &&
      gitStats.value.prState === 'OPEN' &&
      prSnapshot.value?.readyToMerge &&
      forge.value.capabilities.canMergeRequest &&
      forge.value.availability.available
    ),
)

const canBypassMerge = computed(
  () =>
    !!(
      gitStats.value?.prUrl &&
      gitStats.value.prState === 'OPEN' &&
      prSnapshot.value?.state === 'OPEN' &&
      prSnapshot.value.mergeable !== 'CONFLICTING' &&
      forge.value.id === 'github' &&
      forge.value.capabilities.canMergeRequest &&
      forge.value.availability.available
    ),
)

const hasUncommittedChanges = computed(() => {
  const workingTree = gitStats.value?.workingTree
  if (!workingTree) return false
  return workingTree.staged + workingTree.modified + workingTree.untracked > 0
})

// Le bouton fractionné déclenchait un REBASE — qui réécrit l'historique — ou un
// simple pull, selon `unpushedCount === -1` (« pas d'amont »), invisible à
// l'écran, et sous le même libellé. On nomme désormais l'action réelle, et le
// rebase n'est plus jamais implicite : il reste une entrée explicite du menu.
const hasUpstream = computed(() => gitStats.value !== null && gitStats.value.unpushedCount !== -1)
const syncLabel = computed(() => (hasUpstream.value ? t('git.pull') : t('git.fetch')))

function handleSyncPrimary() {
  if (hasUpstream.value) void handlePull()
  else void handleFetchAll()
}

const createPrDisabledReason = computed(() => {
  if (!gitStats.value) return ''
  // Branch-not-pushed takes priority (most actionable for the user)
  if (gitStats.value.unpushedCount === -1) return t('git.createPrNoRemote')
  // Forge availability gates
  if (!forge.value.availability.available) {
    const reason = forge.value.availability.reason
    if (reason === 'cli_missing') {
      return t('git.forgeCliMissing', { cli: forgeCli.value, request: forge.value.capabilities.requestTermShort })
    }
    if (reason === 'not_authenticated') {
      return t('git.forgeNotAuthenticated', { cli: forgeCli.value })
    }
    // Generic fallback for unknown unavailability reasons
    return t('git.forgeCliMissing', { cli: forgeCli.value, request: forge.value.capabilities.requestTermShort })
  }
  return ''
})

const lifecycleBlocker = computed(() => {
  const reason = getActionBlocker({
    missingWorkspace: !props.workspace,
    purged: !!props.workspace?.worktreePurgedAt,
    archived: isArchived.value,
  })
  return reason ? t(`blockers.${reason}`) : null
})
const syncBlocker = computed(
  () =>
    lifecycleBlocker.value ||
    (pushing.value || pulling.value || rebasing.value || merging.value || fetching.value
      ? t('blockers.operation')
      : null),
)
const pullBlocker = computed(
  () => syncBlocker.value || (gitStats.value?.unpushedCount === -1 ? t('git.pullNoUpstream') : null),
)
const openPrBlocker = computed(
  () =>
    lifecycleBlocker.value ||
    (pushing.value || openingPr.value ? t('blockers.operation') : null) ||
    (!canOpenPr.value ? createPrDisabledReason.value || t('blockers.configuration') : null),
)
const pushBlocker = computed(
  () =>
    lifecycleBlocker.value ||
    pushBlockedTooltip.value ||
    (openingPr.value || pulling.value || rebasing.value || pushing.value ? t('blockers.operation') : null),
)

// Keep force push in overflow when the Push row is hidden (already up to date).
const canRenameBranch = computed<boolean>(() => props.workspace?.worktreeOwned !== false)
const hasOverflowActions = computed<boolean>(() => {
  if (!props.workspace) return false
  return (
    canRenameBranch.value ||
    !!(gitStats.value?.prUrl && gitStats.value.prState === 'OPEN') ||
    changeSourceBranchEnabled.value ||
    gitStats.value?.unpushedCount === 0
  )
})

// Branch divergence dialog state
const divergenceDialogOpen = ref(false)
const divergenceInitialTab = ref<'ahead' | 'behind'>('ahead')

function openDivergence(tab: 'ahead' | 'behind') {
  divergenceInitialTab.value = tab
  divergenceDialogOpen.value = true
}

let inflightController: AbortController | null = null
let inflightFreshFetch = false

async function loadGitStats(opts: { freshFetch?: boolean | 'auto' } = {}) {
  if (!props.workspace) {
    gitStats.value = null
    return
  }
  // Background updates must not replace the fresh read that unlocks cached values.
  if (inflightFreshFetch && inflightController && !inflightController.signal.aborted && !opts.freshFetch) return
  const freshFetch = opts.freshFetch || (statsReadOnly.value && 'auto')
  inflightController?.abort()
  const controller = new AbortController()
  inflightController = controller
  inflightFreshFetch = !!freshFetch
  const wsIdAtStart = props.workspace.id
  loadingStats.value = true
  try {
    const stats = await store.fetchGitStats(wsIdAtStart, { freshFetch, signal: controller.signal })
    if (controller.signal.aborted) return
    if (props.workspace?.id !== wsIdAtStart) return
    gitStats.value = stats
    statsError.value = null
  } catch (err) {
    if (controller.signal.aborted || props.workspace?.id !== wsIdAtStart) return
    statsError.value = err instanceof Error ? err.message : String(err)
  } finally {
    // Only the still-current request may clear the loading flag — a
    // superseded (aborted) request finishing here must not flip the spinner
    // off while a newer request it was replaced by is still in flight.
    if (inflightController === controller) {
      inflightController = null
      inflightFreshFetch = false
      loadingStats.value = false
    }
  }
}

async function handleRefreshAll() {
  const id = props.workspace?.id
  if (!id) return
  await Promise.allSettled([loadGitStats({ freshFetch: true }), store.refreshPrSnapshot(id)])
}

// Refresh when agent runs git commands (debounced)
let gitRefreshTimeout: ReturnType<typeof setTimeout> | null = null

watch(
  () => props.workspace?.id,
  (newId, oldId) => {
    inflightController?.abort()
    if (gitRefreshTimeout) {
      clearTimeout(gitRefreshTimeout)
      gitRefreshTimeout = null
    }
    // Keep the target workspace visible and usable while refreshing its cached values.
    if (newId !== oldId) {
      gitStats.value = newId ? (store.gitStatsCache[newId] ?? null) : null
      statsError.value = null
      commits.value = []
      checkoutOpen.value = false
      showCommits.value = false
      showCommitDialog.value = false
      showCompareDialog.value = false
      divergenceDialogOpen.value = false
      conflictDialog.value = false
      dirtyDialog.value = false
      sourceChangeErrorDialog.value = false
    }
    if (newId) {
      loadGitStats({ freshFetch: 'auto' })
    }
  },
  { immediate: true },
)

watch(
  () => store.gitRefreshTrigger,
  () => {
    if (gitRefreshTimeout) clearTimeout(gitRefreshTimeout)
    gitRefreshTimeout = setTimeout(() => loadGitStats(), 3000)
  },
)

// Sync the panel from the global gitStatsCache — kept ≤30s fresh by
// WorkspaceList's `fetchWorkspacesInfo` poll. Lets the open GitPanel reflect
// background watcher updates without its own self-poll. Guarded against an
// in-flight manual refresh so the freshFetch result wins when it lands.
watch(
  () => {
    const id = props.workspace?.id
    return id ? store.gitStatsCache[id] : null
  },
  (cached) => {
    if (!cached) return
    if (loadingStats.value || statsReadOnly.value) return
    gitStats.value = cached
  },
)

onBeforeUnmount(() => {
  panelUnmounted = true
  window.removeEventListener('kobo:select-diff', onSelectDiff)
  if (gitRefreshTimeout) {
    clearTimeout(gitRefreshTimeout)
    gitRefreshTimeout = null
  }
  inflightController?.abort()
})

onMounted(() => {
  window.addEventListener('kobo:select-diff', onSelectDiff)
})

type CheckoutMode = 'switch' | 'rename' | 'move'
const checkoutMode = ref<CheckoutMode>('switch')
const reconciling = ref(false)

function openCheckout(mode: CheckoutMode) {
  checkoutMode.value = mode
  checkoutOpen.value = true
}

/** True when the worktree is not on the recorded branch. A paused rebase detaches HEAD on purpose. */
const branchMismatch = computed<boolean>(() => {
  const stats = gitStats.value
  return (
    canRenameBranch.value &&
    !loadingStats.value &&
    stats?.currentBranch !== undefined &&
    !stats.ongoingOperation &&
    stats.currentBranch !== props.workspace?.workingBranch
  )
})

async function reconcile(mode: 'adopt' | 'restore') {
  const id = props.workspace?.id
  if (!id) return
  reconciling.value = true
  try {
    if (mode === 'adopt') await store.resyncWorkspaceBranch(id)
    else await store.restoreWorkspaceBranch(id)
    $q.notify({ type: 'positive', message: t('checkout.reconciled'), position: 'top' })
  } catch (e) {
    $q.notify({ type: 'negative', message: checkoutErrorMessage(e, t), position: 'top', timeout: 0 })
  } finally {
    reconciling.value = false
    if (props.workspace?.id === id) void loadGitStats()
  }
}

// HTML-escape a branch name before it lands in an `html: true` dialog message.
// Defensive: branch names come from user input (workspace creation form) and
// could in theory contain characters that would otherwise break layout or
// inject markup. Cheap to apply, impossible to regret.
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function runRebase(opts?: { autostash?: boolean }) {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  rebasing.value = true
  try {
    const qs = opts?.autostash ? '?autostash=1' : ''
    const res = await apiFetchResponse(`/api/workspaces/${props.workspace.id}/rebase${qs}`, { method: 'POST' })
    if (res.status === 409) {
      const data = await res.json()
      if (data.code === 'dirty_worktree') {
        openDirtyDialog('rebase', data.status)
        return
      }
      openConflictDialog('rebase', Array.isArray(data.files) ? data.files : [])
      return
    }
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.rebaseFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.rebaseSuccess'), position: 'top' })
    loadGitStats()
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.rebaseFailed')
    reportGitFailure(msg, () => void runRebase(opts))
  } finally {
    rebasing.value = false
  }
}

function handleRebase() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.rebaseConfirmTitle'),
    message: t('git.rebaseConfirmMessage', {
      branch: `<code class="git-branch-code">${escapeHtml(props.workspace.sourceBranch)}</code>`,
    }),
    html: true,
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('git.rebase'), color: 'orange-4' },
  }).onOk(() => {
    void runRebase()
  })
}

async function runMerge(opts?: { autostash?: boolean }) {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  merging.value = true
  try {
    const qs = opts?.autostash ? '?autostash=1' : ''
    const res = await apiFetchResponse(`/api/workspaces/${props.workspace.id}/merge${qs}`, { method: 'POST' })
    if (res.status === 409) {
      const data = await res.json()
      if (data.code === 'dirty_worktree') {
        openDirtyDialog('merge', data.status)
        return
      }
      openConflictDialog('merge', Array.isArray(data.files) ? data.files : [])
      return
    }
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.mergeFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.mergeSuccess'), position: 'top' })
    loadGitStats()
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.mergeFailed')
    reportGitFailure(msg, () => void runMerge(opts))
  } finally {
    merging.value = false
  }
}

function handleMerge() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.mergeConfirmTitle'),
    message: t('git.mergeConfirmMessage', {
      branch: `<code class="git-branch-code">${escapeHtml(props.workspace.sourceBranch)}</code>`,
    }),
    html: true,
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('git.merge'), color: 'primary' },
  }).onOk(() => {
    void runMerge()
  })
}

function openConflictDialog(op: 'merge' | 'rebase' | 'cherry-pick', files: string[]) {
  conflictOperation.value = op
  conflictFiles.value = files
  conflictDialog.value = true
  // Refresh so the stats carry the operation as soon as it starts.
  loadGitStats()
}

function openDirtyDialog(
  op: 'rebase' | 'merge' | 'pull',
  status: { staged: number; modified: number; untracked: number },
) {
  dirtyOperation.value = op
  dirtyStatus.value = status
  dirtyCommitMode.value = false
  dirtyCommitMessage.value = ''
  dirtyBusy.value = false
  dirtyDialog.value = true
}

async function commitChangesDirectly() {
  if (statsReadOnly.value) return
  if (!props.workspace || !commitMessage.value.trim()) return
  committingDirect.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/commit-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: commitMessage.value.trim() }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error ?? t('git.commitFailed'))
    }
    showCommitDialog.value = false
    commitMessage.value = ''
    await loadGitStats({ freshFetch: true })
  } catch (err) {
    $q.notify({
      type: 'negative',
      message: err instanceof Error ? err.message : t('git.commitFailed'),
      position: 'top',
      timeout: 0,
    })
  } finally {
    committingDirect.value = false
  }
}

async function commitWithAgent() {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  committingWithAgent.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/commit-with-agent`, {
      method: 'POST',
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error ?? t('git.commitFailed'))
    }
    showCommitDialog.value = false
    $q.notify({ type: 'positive', message: t('git.commitAgentSuccess'), position: 'top' })
  } catch (err) {
    $q.notify({
      type: 'negative',
      message: err instanceof Error ? err.message : t('git.commitFailed'),
      position: 'top',
      timeout: 0,
    })
  } finally {
    committingWithAgent.value = false
  }
}

// Re-run the original operation after a recovery step succeeded.
function retryDirtyOperation(opts?: { autostash?: boolean }) {
  const op = dirtyOperation.value
  dirtyDialog.value = false
  if (op === 'rebase') void runRebase(opts)
  else if (op === 'merge') void runMerge(opts)
  else if (op === 'pull') void runPull(opts)
}

function dirtyStash() {
  retryDirtyOperation({ autostash: true })
}

async function dirtyCommit() {
  if (statsReadOnly.value) return
  if (!props.workspace || !dirtyCommitMessage.value.trim()) return
  dirtyBusy.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/commit-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: dirtyCommitMessage.value.trim() }),
    })
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.commitFailed'))
    }
    retryDirtyOperation()
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.commitFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    dirtyBusy.value = false
  }
}

function dirtyDiscard() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.dirtyDiscardConfirmTitle'),
    message: t('git.dirtyDiscardConfirmMessage'),
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('git.dirtyDiscard'), color: 'red-4' },
  }).onOk(async () => {
    if (statsReadOnly.value) return
    dirtyBusy.value = true
    try {
      const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace!.id}/git/discard`, {
        method: 'POST',
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error ?? t('git.discardFailed'))
      }
      retryDirtyOperation()
    } catch (e) {
      const msg = e instanceof Error ? e.message : t('git.discardFailed')
      $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
    } finally {
      dirtyBusy.value = false
    }
  })
}

/**
 * Abandonner jette TOUT le travail de résolution en cours et remet le worktree
 * dans son état d'avant l'opération. C'est irréversible : la règle du projet
 * impose donc une confirmation, que ce bouton n'avait pas.
 */
function abortGitOperation() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.conflictAbortConfirmTitle'),
    message: t('git.conflictAbortConfirmMessage', { op: conflictOperation.value || 'rebase' }),
    dark: true,
    persistent: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { unelevated: true, label: t('git.conflictAbort'), color: 'red-6' },
  }).onOk(() => void runAbortGitOperation())
}

// Shared by abort / continue when the server answers 409: the operation no
// longer exists, so the dialogue and the local lock are stale.
function settleFinishedOperation() {
  conflictDialog.value = false
  conflictOperation.value = null
  loadGitStats()
}

async function runAbortGitOperation() {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  conflictAborting.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/abort`, { method: 'POST' })
    if (res.status === 409) {
      // The operation is already over (the agent finished it meanwhile):
      // nothing to abort, so drop the stale dialogue instead of blocking.
      await res.text()
      settleFinishedOperation()
      return
    }
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.abortFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.conflictAborted'), position: 'top' })
    conflictDialog.value = false
    conflictOperation.value = null
    loadGitStats()
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.abortFailed')
    reportGitFailure(msg, () => void runAbortGitOperation())
  } finally {
    conflictAborting.value = false
  }
}

async function continueGitOperation() {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  conflictContinuing.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/continue`, {
      method: 'POST',
    })
    if (res.status === 409) {
      await res.text()
      settleFinishedOperation()
      return
    }
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.continueFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.conflictContinued'), position: 'top' })
    conflictDialog.value = false
    conflictOperation.value = null
    loadGitStats()
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.continueFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    conflictContinuing.value = false
  }
}

async function resolveWithAgent() {
  if (statsReadOnly.value) return
  if (!props.workspace || !conflictOperation.value) return
  conflictResolving.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/git/resolve-with-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation: conflictOperation.value, files: conflictFiles.value }),
    })
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.handoffFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.conflictHandoffSuccess'), position: 'top' })
    conflictDialog.value = false
    // The agent now owns the resolution and this panel cannot tell when it
    // lands; release the local lock and let the server's 409 cover the gap.
    conflictOperation.value = null
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('git.handoffFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    conflictResolving.value = false
  }
}

/**
 * Envoi. La règle du projet est « pas de dialogue pour le réversible,
 * dialogue pour le destructif » : un push normal ne réécrit rien, il n'a donc
 * rien à confirmer. Le dialogue n'existait que pour héberger le basculeur
 * d'envoi forcé — lequel a désormais sa propre entrée, avec sa propre
 * confirmation.
 */
/**
 * `/push` and `/force-push` share one response contract: 409
 * `operation_in_progress` while a merge / rebase / cherry-pick is paused,
 * `upToDate` on success when origin already had everything. Both callers
 * report it the same way.
 */
function notifyPushOutcome(result: PushResult, successMessage: string) {
  if (result.upToDate) {
    $q.notify({ type: 'warning', message: t('git.pushUpToDate'), position: 'top' })
  } else {
    $q.notify({ type: 'positive', message: successMessage, position: 'top' })
  }
  loadGitStats()
}

function notifyPushFailure(e: unknown) {
  if (e instanceof WorkspaceActionError && e.code === 'operation_in_progress') {
    $q.notify({
      type: 'warning',
      message: t('git.pushBlockedByOperation', { operation: e.operation ?? conflictOperation.value ?? 'rebase' }),
      position: 'top',
      timeout: 0,
      closeBtn: t('common.close'),
    })
    return
  }
  $q.notify(
    pushFailureNotification(e, t, handleForcePush, (message) => {
      $q.dialog({ title: t('common.details'), message, dark: true })
    }),
  )
}

async function runPush(force: boolean) {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  pushing.value = true
  try {
    const result = await store.pushBranch(props.workspace.id, { force })
    notifyPushOutcome(result, force ? t('git.branchForcePushed') : t('git.branchPushed'))
  } catch (e) {
    notifyPushFailure(e)
  } finally {
    pushing.value = false
  }
}

function handlePush() {
  void runPush(false)
}

/** Envoi forcé : destructif côté distant, donc confirmation obligatoire. */
function handleForcePush() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.forcePush'),
    message: t('git.forcePushHint'),
    dark: true,
    persistent: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { unelevated: true, label: t('git.forcePush'), color: 'orange-7' },
  }).onOk(() => void runPush(true))
}

// Fetch directly (not via the store) so we can inspect the 409 `dirty_worktree`
// body and route it to the recovery dialog — same shape as runRebase/runMerge.
async function runPull(opts?: { autostash?: boolean }) {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  pulling.value = true
  try {
    const qs = opts?.autostash ? '?autostash=1' : ''
    const res = await apiFetchResponse(`/api/workspaces/${props.workspace.id}/pull${qs}`, { method: 'POST' })
    if (res.status === 409) {
      const data = await res.json()
      if (data.code === 'dirty_worktree') {
        openDirtyDialog('pull', data.status)
        return
      }
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error ?? t('git.pullFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.branchPulled'), position: 'top' })
    loadGitStats()
  } catch (e) {
    console.error('[GitPanel] pull failed:', e)
    const msg = e instanceof Error ? e.message : t('git.pullFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    pulling.value = false
  }
}

function handlePull() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.pullConfirmTitle'),
    message: t('git.pullConfirmMessage', {
      branch: `<code class="git-branch-code">${escapeHtml(props.workspace.workingBranch)}</code>`,
    }),
    html: true,
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('git.pull'), color: 'kobo-2' },
  }).onOk(() => {
    void runPull()
  })
}

// Plain `git fetch` of the workspace repo (all branches of origin). Safe/read-only,
// so no confirmation dialog; refresh stats afterwards so divergence + branches update.
async function handleFetchAll() {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  fetching.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/fetch`, { method: 'POST' })
    if (!res.ok) {
      const data = await res.json()
      throw new Error(data.error ?? t('git.operationFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.fetchSuccess'), position: 'top' })
    loadGitStats()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    $q.notify({ type: 'negative', message: t('git.fetchFailed', { error: msg }), position: 'top' })
  } finally {
    fetching.value = false
  }
}

function viewPr() {
  if (gitStats.value?.prUrl) {
    window.open(gitStats.value.prUrl, '_blank', 'noopener,noreferrer')
  }
}

function handleChangePrBase() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.changePrBaseTitle'),
    message: t('git.changePrBaseMessage', { request: forge.value.capabilities.requestTermShort }),
    prompt: {
      model: props.workspace.sourceBranch,
      type: 'text',
    },
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('common.save'), color: 'primary' },
  }).onOk(async (newBase: string) => {
    if (statsReadOnly.value || !newBase.trim() || !props.workspace) return
    changingBase.value = true
    try {
      const res = await apiFetchResponseForStatus(`/api/workspaces/${props.workspace.id}/change-pr-base`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base: newBase.trim() }),
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error ?? t('git.operationFailed'))
      }
      $q.notify({
        type: 'positive',
        message: t('git.changePrBaseSuccess', { request: forge.value.capabilities.requestTermShort }),
        position: 'top',
      })
      loadGitStats()
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message
          : t('git.changePrBaseFailed', { request: forge.value.capabilities.requestTermShort })
      $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
    } finally {
      changingBase.value = false
    }
  })
}

function handleMergeRequest(bypass = false) {
  const allowed = () => (bypass ? canBypassMerge.value : canMergeRequest.value)
  if (statsReadOnly.value || isArchived.value || !props.workspace || !allowed() || mergingRequest.value) return
  const workspace = props.workspace
  const expected =
    forge.value.id === 'github' && prSnapshot.value?.headSha
      ? { number: prSnapshot.value.number, headSha: prSnapshot.value.headSha }
      : undefined
  if (forge.value.id === 'github' && !expected) {
    $q.notify({ type: 'warning', message: t('git.mergeRevisionChanged') })
    void store.refreshPrSnapshot(workspace.id)
    return
  }
  const methods = forge.value.capabilities.mergeMethods
  const canDeleteBranch = forge.value.capabilities.canDeleteRemoteBranch
  const request = forge.value.capabilities.requestTermShort
  $q.dialog({
    title: t(bypass ? 'git.mergeBypassRequirements' : 'git.mergeRequestConfirmTitle', { request }),
    message: t(bypass ? 'git.mergePolicyMessage' : 'git.mergeRequestConfirmMessage', { request }),
    ...(bypass ? { focus: 'cancel' as const } : {}),
    ...(methods?.length
      ? {
          options: {
            type: 'radio' as const,
            model: methods[0],
            items: methods.map((method) => ({ label: t(`git.mergeMethod.${method}`), value: method })),
          },
        }
      : {}),
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: {
      flat: true,
      label: t(bypass ? 'git.mergeAsAdmin' : 'git.mergeRequest', { request }),
      color: bypass ? 'negative' : 'deep-orange-5',
    },
  }).onOk(async (method: unknown) => {
    if (props.workspace?.id !== workspace.id || !allowed()) return
    if (methods?.length && (!isMergeMethod(method) || !methods.includes(method))) return
    await performMerge(method, bypass)
  })

  async function performMerge(method: unknown, admin = false) {
    if (
      statsReadOnly.value ||
      isArchived.value ||
      panelUnmounted ||
      props.workspace?.id !== workspace.id ||
      mergingRequest.value ||
      (admin ? !canBypassMerge.value : !canMergeRequest.value)
    )
      return
    if (expected && (prSnapshot.value?.number !== expected.number || prSnapshot.value?.headSha !== expected.headSha)) {
      $q.notify({ type: 'warning', message: t('git.mergeRevisionChanged') })
      return
    }
    mergingAsAdmin.value = admin
    mergingRequest.value = true
    try {
      const res = await apiFetchResponse(`/api/workspaces/${workspace.id}/merge-pr`, {
        method: 'POST',
        ...(methods?.length || admin || expected
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...(methods?.length ? { method } : {}),
                ...(admin ? { admin: true } : {}),
                ...(expected ? { expected } : {}),
              }),
            }
          : {}),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        if (data.code === 'merge_revision_changed') {
          void store.refreshPrSnapshot(workspace.id)
          throw new Error(t('git.mergeRevisionChanged'))
        }
        if (data.code === 'merge_policy_blocked') {
          if (!panelUnmounted && !admin && forge.value.id === 'github' && props.workspace?.id === workspace.id) {
            $q.dialog({
              title: t('git.mergePolicyTitle'),
              message: t('git.mergePolicyMessage'),
              dark: true,
              focus: 'cancel',
              cancel: { flat: true, label: t('git.mergeKeepProtections'), color: 'kobo-2' },
              ok: { flat: true, label: t('git.mergeAsAdmin'), color: 'negative' },
            }).onOk(() => performMerge(method, true))
            return
          }
          throw new Error(t('git.mergeAdminFailed'))
        }
        throw new Error(admin ? t('git.mergeAdminFailed') : (data.error ?? t('git.mergeRequestFailed', { request })))
      }
      const data = (await res.json()) as { merged: boolean; branch: string }
      $q.notify({
        type: data.merged ? 'positive' : 'info',
        message: t(data.merged ? 'git.mergeRequestSuccess' : 'git.mergeRequestPending', { request }),
        position: 'top',
      })
      void Promise.allSettled([loadGitStats({ freshFetch: true }), store.refreshPrSnapshot(workspace.id)])
      if (data.merged && canDeleteBranch) {
        $q.dialog({
          title: t('git.deleteRemoteBranchTitle'),
          message: t('git.deleteRemoteBranchMessage', { branch: data.branch }),
          dark: true,
          noRouteDismiss: true,
          cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
          ok: { flat: true, label: t('git.deleteRemoteBranch'), color: 'negative' },
        }).onOk(() => {
          void deleteRemoteBranch(workspace.id, data.branch)
        })
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : t('git.mergeRequestFailed', { request })
      $q.notify({ type: 'negative', message, position: 'top', timeout: 0 })
    } finally {
      mergingRequest.value = false
    }
  }
}

async function deleteRemoteBranch(workspaceId: string, branch: string) {
  // Suppression d'une branche distante : destructive et lente (aller-retour
  // réseau). Elle n'avait aucun indicateur — l'utilisateur ne savait pas si
  // son clic était parti.
  deletingRemoteBranch.value = true
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${workspaceId}/delete-remote-branch`, {
      method: 'POST',
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error ?? t('git.operationFailed'))
    }
    $q.notify({ type: 'positive', message: t('git.deleteRemoteBranchSuccess', { branch }), position: 'top' })
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: e instanceof Error ? e.message : t('git.deleteRemoteBranchFailed'),
      position: 'top',
    })
  } finally {
    deletingRemoteBranch.value = false
  }
}

const changingSource = ref(false)

function promptForcePush() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.changeSourceForcePushTitle'),
    message: t('git.changeSourceForcePushMessage'),
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('git.forcePush'), color: 'primary' },
  }).onOk(async () => {
    if (!props.workspace) return
    pushing.value = true
    try {
      const result = await store.forcePushBranch(props.workspace.id)
      notifyPushOutcome(result, t('git.changeSourceForcePushDone'))
    } catch (e) {
      notifyPushFailure(e)
    } finally {
      pushing.value = false
    }
  })
}

async function handleChangeSourceBranch() {
  if (!props.workspace) return
  $q.dialog({
    title: t('git.changeSourceBranchTitle'),
    message: t('git.changeSourceBranchMessage'),
    prompt: { model: '', type: 'text' },
    dark: true,
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { flat: true, label: t('common.save'), color: 'primary' },
  }).onOk(async (newBase: string) => {
    if (statsReadOnly.value || !newBase.trim() || !props.workspace) return
    changingSource.value = true
    // Six-second spinner toast — the operation is also dismissed in `finally`
    // when it resolves sooner.
    const dismissLoader = $q.notify({
      group: false,
      spinner: true,
      message: t('git.changeSourceBranchLoading'),
      position: 'top',
      timeout: DEFAULT_TOAST_TIMEOUT_MS,
    })
    try {
      const res = await apiFetchResponse(`/api/workspaces/${props.workspace.id}/change-source-branch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newBase: newBase.trim() }),
      })
      const data = await res.json()
      if (!res.ok) {
        const msg =
          data.code === 'too_many_commits'
            ? t('git.changeSourceBranchTooMany', { n: data.commitCount ?? 0 })
            : data.code === 'dirty_worktree'
              ? t('git.changeSourceBranchDirty')
              : data.code === 'agent_running'
                ? t('git.changeSourceBranchAgentRunning')
                : (data.error ?? t('git.operationFailed'))
        // The server attaches `ongoingOperation` (cherry-pick / merge / rebase)
        // when a partial git state was left behind (typically a custom script
        // that crashed mid-flight). Route to the abort-aware dialog so the
        // user can clean up in one click instead of dropping to a terminal.
        if (
          data.ongoingOperation === 'cherry-pick' ||
          data.ongoingOperation === 'merge' ||
          data.ongoingOperation === 'rebase'
        ) {
          openSourceChangeErrorDialog(msg, data.ongoingOperation)
        } else {
          $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
        }
        return
      }
      // The server updated source_branch for every ok status (done / aligned /
      // conflict). Mirror it into the store so the GitPanel header reflects the
      // new source branch immediately — without waiting for the pr-watcher poll.
      if (props.workspace) {
        store.updateWorkspaceFromEvent(props.workspace.id, { sourceBranch: newBase.trim() })
      }
      if (data.status === 'conflict') {
        openConflictDialog('cherry-pick', [])
      } else {
        const key = data.status === 'aligned' ? 'git.changeSourceBranchAligned' : 'git.changeSourceBranchDone'
        $q.notify({ type: 'positive', message: t(key, { branch: newBase.trim() }), position: 'top' })
        if (data.forcePushNeeded) promptForcePush()
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : t('git.operationFailed')
      $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
    } finally {
      dismissLoader()
      changingSource.value = false
      loadGitStats()
    }
  })
}

async function handleOpenPr() {
  if (statsReadOnly.value) return
  if (!props.workspace) return
  openingPr.value = true
  try {
    const result = await store.openPullRequest(props.workspace.id)
    $q.notify({
      type: 'positive',
      message: t('git.prCreated', { n: result.prNumber, request: forge.value.capabilities.requestTermShort }),
      caption: result.prUrl,
      position: 'top',
      timeout: 5000,
    })
    loadGitStats()
  } catch (e) {
    if (e instanceof WorkspaceActionError && e.code === 'branch_not_pushed') {
      $q.notify({
        type: 'warning',
        message: t('git.pushFirst'),
        position: 'top',
        timeout: 6000,
      })
      return
    }
    if (e instanceof WorkspaceActionError && e.code === 'base_not_pushed') {
      $q.notify({
        type: 'warning',
        message: t('git.pushBaseFirst', { branch: props.workspace.sourceBranch }),
        caption: e.message,
        position: 'top',
        timeout: 0,
      })
      return
    }
    if (e instanceof WorkspaceActionError && e.code === 'unpushed_commits') {
      $q.notify({
        type: 'warning',
        message: t('git.unpushedCommits'),
        position: 'top',
        timeout: 6000,
      })
      return
    }
    const msg = e instanceof Error ? e.message : t('git.openPrFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    openingPr.value = false
  }
}
</script>

<style lang="scss" scoped>
.git-content { border: 0; margin: 0; padding: 0; min-width: 0; }
.git-btn {
  font-size: 12px;
  min-height: 30px;
}
// Commit list — compact rows, clickable, hoverable.
.commit-toggle:hover {
  background-color: rgba(255, 255, 255, 0.03);
  border-radius: 3px;
}
.commit-list {
  max-height: 260px;
  overflow-y: auto;
  border-left: 2px solid rgba(255, 255, 255, 0.04);
  margin-left: 7px; // align with the commit icon above
  padding-left: 6px;
}
.commit-item {
  padding: 3px 4px;
  font-size: 11px;
  line-height: 1.3;
  border-radius: 3px;
  transition: background-color 0.1s;
}
.commit-item:hover {
  background-color: rgba(129, 140, 248, 0.08);
}
.commit-item-icon {
  flex-shrink: 0;
}
.commit-sha {
  font-family: var(--kobo-font-mono);
  font-size: 10.5px;
  flex-shrink: 0;
}
.commit-subject {
  font-size: 11px;
  min-width: 0;
}
.arrow-clickable {
  transition: opacity 0.15s;
}
.arrow-clickable:hover {
  opacity: 0.75;
  text-decoration: underline;
}
.git-subcard {
  // DESIGN.md documents --kobo-surface for "cards, panels" and
  // --kobo-surface-2 for "inputs, popovers" — the mass hex substitution
  // picked the nearest color, not the matching role. --kobo-surface-2 is
  // nearly indistinguishable from --kobo-bg, which silently flattened the
  // visual separation these subcards used to have.
  background: var(--kobo-surface);
  border-radius: 4px;
  padding: 8px 10px;
  margin-bottom: 8px;
}

.git-subcard-title {
  color: var(--kobo-text-3);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  margin-bottom: 6px;
}

.git-subcard--error {
  border: 1px solid var(--kobo-danger);
}

.git-output-pre {
  font-family: var(--kobo-font-mono);
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

<!-- Non-scoped: .git-branch-code is also rendered inside Quasar dialogs
     (message html:true) which teleport their DOM outside this component,
     so a scoped rule wouldn't reach them. -->
<style lang="scss">
.git-branch-code {
  font-family: var(--kobo-font-mono);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 3px;
  background-color: rgba(129, 140, 248, 0.14);
  color: var(--kobo-text-2);
  // Long branch names (e.g. `feature/<TK-id>--<long-slug>`) used to force a
  // horizontal scrollbar inside the push/merge/rebase dialogs because of
  // `white-space: nowrap`. `overflow-wrap: anywhere` keeps short names on
  // a single line and only breaks when the container would otherwise overflow.
  overflow-wrap: anywhere;
}
</style>

<style scoped>
.git-subcard > .q-btn { min-height: 30px; font-size: 12px; }
@media (pointer: coarse) { .git-btn, .git-subcard > .q-btn { min-height: 40px; } }
</style>
