<template>
  <PageContainer>
    <div class="probe-page">
      <header class="page-head">
        <div>
          <h1 class="page-title">
            {{ t('ui.channelProbeTitle') }}
          </h1>
          <p class="page-sub">
            {{ t('ui.channelProbeHierarchy') }} ·
            {{ t('ui.channelProbeUpdated') }} <span>{{ overview ? new Date(overview.generated_at_unix_secs * 1000).toLocaleString() : '—' }}</span>
          </p>
        </div>
        <div class="head-actions">
          <span class="text-xs text-muted-foreground">{{ t('ui.channelProbeWindow') }}</span>
          <button
            class="btn"
            :aria-pressed="tableView"
            @click="tableView = !tableView"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            ><rect
              x="3"
              y="4"
              width="18"
              height="16"
              rx="2"
            /><path d="M3 10h18M9 10v10" /></svg>
            {{ tableView ? t('ui.channelProbeCardView') : t('ui.channelProbeTableView') }}
          </button>
          <button
            class="btn btn-icon"
            :disabled="loading"
            :title="t('ui.refresh')"
            :aria-label="t('ui.refresh')"
            @click="refresh"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            ><path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 3v6h-6" /></svg>
          </button>
          <button
            class="btn btn-primary"
            disabled
            :title="t('ui.channelProbeSingleRunHint')"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            ><path d="M5 3l14 9-14 9z" /></svg>
            {{ t('ui.channelProbeRunAll') }}
            <span class="whitespace-nowrap">{{ t('ui.channelProbeUnavailable') }}</span>
          </button>
        </div>
      </header>
      <section
        class="card global"
        :aria-label="t('ui.channelProbeGlobal')"
      >
        <div class="card-head">
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            style="color:var(--ink-muted)"
          ><circle
            cx="12"
            cy="12"
            r="3"
          /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.65 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v0c.24.6.83 1.03 1.5 1.03H21a2 2 0 1 1 0 4h-.09c-.67 0-1.26.43-1.51 1.03z" /></svg>
          <h2>{{ t('ui.channelProbeGlobal') }}</h2>
          <span class="hint">{{ t('ui.channelProbeGlobalHint') }}</span>
        </div>
        <div class="global-body">
          <div
            v-for="field in [t('ui.channelProbeEnableGlobal'), t('ui.channelProbeRetention'), t('ui.channelProbeFailureAlerts'), t('ui.channelProbeBackoff'), t('ui.channelProbeConcurrency')]"
            :key="field"
            class="field"
          >
            <span class="field-label">{{ field }}</span><span class="pending">{{ t('ui.channelProbeUnavailable') }}</span>
          </div>
        </div>
      </section>
      <section
        class="kpi-row"
        :aria-label="t('ui.channelProbeHealth')"
      >
        <div class="card tile">
          <div class="tile-label">
            {{ t('ui.channelProbeEnrolledChannels') }}
          </div><div class="tile-value">
            {{ overview?.totals.channel_total ?? '—' }}
          </div><div class="tile-foot">
            {{ t('ui.channelProbeModelCount', { count: overview?.totals.model_total ?? '—' }) }}
          </div>
        </div>
        <div
          v-for="status in channelStates"
          :key="status"
          class="card tile"
        >
          <div class="tile-label">
            {{ statusLabel(status) }}
          </div><div
            class="tile-value"
            :class="status"
          >
            {{ overview?.totals[`channel_${status}`] ?? '—' }}<span class="unit">{{ t('ui.channelProbeChannelUnit') }}</span>
          </div><div class="tile-foot">
            {{ t('ui.channelProbeLatestChannelCheck') }}
          </div>
        </div>
      </section>
      <section
        class="card overview"
        :aria-label="t('ui.channelProbeAvailability')"
      >
        <div class="hero-wrap">
          <div class="hero-fig">
            {{ availability }}<small v-if="availability != null">%</small>
          </div><div class="hero-cap">
            {{ t('ui.channelProbeAvailabilityCaption') }}
            <span v-if="channelChecks?.length && availability == null"> · {{ t('traffic.noScorableChecks') }}</span>
          </div>
        </div>
        <div class="dist">
          <div class="dist-head">
            <span class="dist-title">{{ t('ui.channelProbeDistribution') }}</span><span class="dist-note">{{ t('ui.channelProbeLatestCheck') }}</span>
          </div>
          <div class="segbar">
            <span
              v-for="item in distribution.filter(d => d.count)"
              :key="item.status"
              :class="statusDotClass(item.status)"
              :style="{ flex: item.count }"
              :title="`${statusLabel(item.status)} · ${item.count}`"
            />
          </div>
          <div class="legend">
            <span
              v-for="item in distribution"
              :key="item.status"
              class="legend-item"
            ><i
              class="dot"
              :class="statusDotClass(item.status)"
            />{{ statusLabel(item.status) }} {{ item.count ?? '—' }}</span>
          </div>
        </div>
      </section>
      <div class="list-head">
        <h2>{{ t('ui.channelProbeDetails') }}</h2>
        <div class="acts">
          <button
            class="btn btn-sm"
            @click="enrollOpen = true"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            ><path d="M12 5v14M5 12h14" /></svg>
            {{ t('ui.channelProbeAddChannel') }}
          </button>
          <span class="meta">{{ t('ui.channelProbeExpandHint') }}</span>
        </div>
      </div>
      <ChannelProbeCards
        v-if="!tableView && overview?.targets.length"
        :targets="overview.targets"
        :running-ids="runningIds"
        @run="runTarget"
        @settings="openSettings"
      />
      <div
        v-else-if="!tableView"
        class="card p-5 text-sm"
      >
        {{ !overview ? (loading ? t('ui.channelProbeLoading') : t('ui.channelProbeLoadFailed')) : t('ui.channelProbeEmptyHint') }}
      </div>
      <Card
        v-else
        variant="default"
      >
        <div class="flex flex-wrap items-center gap-3 border-b p-4">
          <div class="relative flex-1 min-w-[12rem]">
            <Search class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              :model-value="keyword"
              :placeholder="t('ui.channelProbeSearchPlaceholder')"
              class="h-8 pl-8"
              @update:model-value="keyword = String($event ?? '')"
            />
          </div>
          <Select
            :model-value="kindFilter"
            @update:model-value="kindFilter = String($event)"
          >
            <SelectTrigger class="h-8 w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="option in kindOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </SelectItem>
            </SelectContent>
          </Select>
          <Select
            :model-value="statusFilter"
            @update:model-value="statusFilter = String($event)"
          >
            <SelectTrigger class="h-8 w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="option in statusOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div
          v-if="loading && !overview"
          class="p-8 text-center text-sm text-muted-foreground"
        >
          {{ t('ui.channelProbeLoading') }}
        </div>
        <div
          v-else-if="visibleTargets.length === 0"
          class="p-8 text-center"
        >
          <p class="text-sm font-medium">
            {{ overview?.targets.length ? t('ui.channelProbeNoResults') : t('ui.channelProbeEmpty') }}
          </p>
          <p
            v-if="!overview?.targets.length"
            class="mt-1 text-xs text-muted-foreground"
          >
            {{ t('ui.channelProbeEmptyHint') }}
          </p>
        </div>
        <Table v-else>
          <TableHeader>
            <TableRow>
              <TableHead>{{ t('ui.channelProbeTarget') }}</TableHead>
              <TableHead class="w-40">
                {{ t('ui.channelProbeCadence') }}
              </TableHead>
              <TableHead class="w-44">
                {{ t('ui.channelProbeLastResult') }}
              </TableHead>
              <TableHead class="w-48">
                {{ t('ui.channelProbeHistory') }}
              </TableHead>
              <TableHead class="w-32">
                {{ t('ui.channelProbeNextRun') }}
              </TableHead>
              <TableHead class="w-28 text-right">
                {{ t('ui.channelProbeActions') }}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow
              v-for="target in visibleTargets"
              :key="target.id"
              :class="target.enabled ? '' : 'opacity-60'"
            >
              <TableCell>
                <div class="flex items-center gap-2">
                  <Badge class="whitespace-nowrap" :variant="target.kind === 'channel' ? 'secondary' : 'outline'">
                    {{ target.kind === 'channel' ? t('ui.channelProbeChannelKind') : t('ui.channelProbeModelKind') }}
                  </Badge>
                  <div class="min-w-0">
                    <div class="truncate text-sm font-medium">
                      {{ target.channel_name || target.channel_id }}
                    </div>
                    <div class="truncate text-xs text-muted-foreground">
                      {{ target.model_name || target.key_id }}
                    </div>
                  </div>
                </div>
              </TableCell>
              <TableCell>
                <div class="text-sm">
                  {{ target.cadence_text }}
                </div>
                <div
                  v-if="target.cadence_is_interval && target.offset_minutes"
                  class="text-xs text-muted-foreground"
                >
                  {{ t('ui.channelProbeOffsetMinutes') }}: {{ target.offset_minutes }}
                </div>
              </TableCell>
              <TableCell>
                <div class="flex items-center gap-2">
                  <span
                    class="h-2.5 w-2.5 shrink-0 rounded-full"
                    :class="statusDotClass(target.last_status ?? 'unknown')"
                  />
                  <span class="text-sm">{{ target.kind === 'model' && target.last_status === 'skip' ? t('ui.channelProbeModelSkipped') : statusLabel(target.last_status) }}</span>
                </div>
                <div class="mt-0.5 text-xs text-muted-foreground">
                  <span v-if="target.last_latency_ms != null">{{ t('ui.channelProbeLatency', { value: formatLatency(target.last_latency_ms) }) }}</span>
                  <span v-else-if="target.last_run_at_unix_secs == null">{{ t('ui.channelProbeNeverRun') }}</span>
                </div>
                <div
                  v-if="target.consecutive_failures > 1"
                  class="mt-0.5 text-xs text-destructive"
                >
                  {{ t('ui.channelProbeConsecutiveFailures', { count: target.consecutive_failures }) }}
                </div>
              </TableCell>
              <TableCell>
                <div class="flex items-center gap-0.5">
                  <button
                    v-for="(cell, index) in target.history"
                    :key="`${target.id}-${index}`"
                    class="h-4 w-1.5 rounded-sm"
                    :class="statusDotClass(cell.status)"
                    type="button"
                    :title="cellTitle(target, cell)"
                    :aria-label="cellTitle(target, cell)"
                    @focus="selectedCells[target.id] = index"
                    @click="selectedCells[target.id] = index"
                  />
                  <span
                    v-for="index in Math.max(0, historyCells - target.history.length)"
                    :key="`${target.id}-pad-${index}`"
                    class="h-4 w-1.5 rounded-sm bg-muted"
                  />
                </div>
                <p v-if="target.history[selectedCells[target.id]]" role="status" class="text-xs">{{ cellTitle(target, target.history[selectedCells[target.id]]) }}</p>
              </TableCell>
              <TableCell>
                <div class="text-sm">
                  {{ target.enabled ? formatNextDue(target.next_due_in_seconds) : t('ui.channelProbePaused') }}
                </div>
                <div
                  v-if="target.last_reason || target.last_status === 'skip'"
                  class="mt-0.5 line-clamp-2 text-xs text-muted-foreground"
                >
                  {{ target.last_status === 'skip' ? target.history[0]?.reason || t('ui.channelProbeSkipReasonUnknown') : target.last_reason }}
                </div>
              </TableCell>
              <TableCell class="text-right">
                <div class="flex items-center justify-end gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    :disabled="runningIds.has(target.id)"
                    @click="runTarget(target)"
                  >
                    <Play
                      class="h-3.5 w-3.5"
                      :class="runningIds.has(target.id) ? 'animate-pulse' : ''"
                    />
                    <span class="sr-only">{{ t('ui.channelProbeRunNow') }}</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    @click="openSettings(target)"
                  >
                    <Settings2 class="h-3.5 w-3.5" />
                    <span class="sr-only">{{ t('ui.channelProbeDialogTitle') }}</span>
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>

      <Card
        v-if="overview?.notes.length"
        variant="default"
        class="mt-4 p-5"
      >
        <h3 class="text-sm font-medium">
          {{ t('ui.channelProbeNotesTitle') }}
        </h3>
        <div class="mt-3 space-y-3">
          <div
            v-for="note in overview?.notes ?? []"
            :key="note.kind"
            class="text-sm"
          >
            <div class="font-medium">
              {{ note.title }}
            </div>
            <p class="mt-0.5 text-xs text-muted-foreground">
              {{ note.body }}
            </p>
          </div>
        </div>
      </Card>
    </div>

    <ChannelProbeEnrollDialog
      v-if="enrollOpen"
      :targets="overview?.targets ?? []"
      @close="enrollOpen = false"
      @saved="onEnrolled"
    />

    <Dialog
      :open="settingsOpen"
      @update:open="settingsOpen = $event"
    >
      <DialogContent class="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{{ t('ui.channelProbeDialogTitle') }}</DialogTitle>
          <DialogDescription>
            {{ settingsTarget?.channel_name || settingsTarget?.channel_id }}
            <span v-if="settingsTarget?.model_name"> · {{ settingsTarget.model_name }}</span>
          </DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <label class="flex items-center justify-between gap-3 text-sm">
            <span>{{ t('ui.channelProbeEnabled') }}</span>
            <Switch
              :model-value="settingsForm.enabled"
              @update:model-value="settingsForm.enabled = Boolean($event)"
            />
          </label>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label class="space-y-1.5 text-sm">
              <span>{{ t('ui.channelProbeFrequency') }}</span>
              <Select
                :model-value="settingsForm.freq"
                @update:model-value="settingsForm.freq = String($event)"
              >
                <SelectTrigger class="h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    v-for="option in freqOptions"
                    :key="option.value"
                    :value="option.value"
                  >
                    {{ option.label }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </label>

            <label
              v-if="settingsForm.freq === 'min' || settingsForm.freq === 'hour'"
              class="space-y-1.5 text-sm"
            >
              <span>{{ settingsForm.freq === 'min' ? t('ui.channelProbeIntervalMinutes') : t('ui.channelProbeIntervalHours') }}</span>
              <Input
                v-model.number="settingsForm.interval_n"
                type="number"
                min="1"
                class="h-9"
              />
            </label>

            <label
              v-if="settingsForm.freq === 'day' || settingsForm.freq === 'week'"
              class="space-y-1.5 text-sm"
            >
              <span>{{ t('ui.channelProbeAtTime') }}</span>
              <Input
                v-model="settingsForm.at_time"
                type="time"
                class="h-9"
              />
            </label>

            <label
              v-if="settingsForm.freq === 'week'"
              class="space-y-1.5 text-sm"
            >
              <span>{{ t('ui.channelProbeWeekDays') }}</span>
              <Input
                v-model="settingsForm.week_days"
                placeholder="1,3,5"
                class="h-9"
              />
            </label>
          </div>

          <label class="space-y-1.5 text-sm block">
            <span>{{ t('ui.channelProbeOffsetMinutes') }}</span>
            <Input
              v-model.number="settingsForm.offset_minutes"
              type="number"
              min="0"
              max="59"
              class="h-9"
            />
            <span class="block text-xs text-muted-foreground">{{ t('ui.channelProbeOffsetHint') }}</span>
          </label>

          <label
            v-if="settingsTarget?.kind === 'model'"
            class="space-y-1.5 text-sm block"
          >
            <span>{{ t('ui.channelProbeProbeMessage') }}</span>
            <Textarea
              v-model="settingsForm.probe_message"
              rows="3"
            />
            <span class="block text-xs text-muted-foreground">{{ t('ui.channelProbeProbeMessageHint') }}</span>
          </label>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            @click="settingsOpen = false"
          >
            {{ t('ui.channelProbeCancel') }}
          </Button>
          <Button
            :disabled="saving"
            @click="saveSettings"
          >
            {{ t('ui.channelProbeSave') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </PageContainer>
</template>

<script setup lang="ts">
import { useI18n } from '@/i18n'
const { t } = useI18n()

import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Play, Search, Settings2 } from 'lucide-vue-next'
import {
  fetchChannelProbeOverview,
  runChannelProbeTarget,
  patchChannelProbeTarget,
  type ChannelProbeOverview,
  type ChannelProbeHistoryCell,
  type ChannelProbeStatus,
  type ChannelProbeTargetView,
} from '@/api/channel-probe'
import ChannelProbeEnrollDialog from './ChannelProbeEnrollDialog.vue'
import { PageContainer } from '@/components/layout'
import { Badge } from '@/components/ui'
import Button from '@/components/ui/button.vue'
import Card from '@/components/ui/card.vue'
import Input from '@/components/ui/input.vue'
import Switch from '@/components/ui/switch.vue'
import Textarea from '@/components/ui/textarea.vue'
import Dialog from '@/components/ui/dialog/Dialog.vue'
import DialogContent from '@/components/ui/dialog/DialogContent.vue'
import DialogDescription from '@/components/ui/dialog/DialogDescription.vue'
import DialogFooter from '@/components/ui/dialog/DialogFooter.vue'
import DialogHeader from '@/components/ui/dialog/DialogHeader.vue'
import DialogTitle from '@/components/ui/dialog/DialogTitle.vue'
import Select from '@/components/ui/select.vue'
import SelectContent from '@/components/ui/select-content.vue'
import SelectItem from '@/components/ui/select-item.vue'
import SelectTrigger from '@/components/ui/select-trigger.vue'
import SelectValue from '@/components/ui/select-value.vue'
import Table from '@/components/ui/table.vue'
import TableBody from '@/components/ui/table-body.vue'
import TableCell from '@/components/ui/table-cell.vue'
import TableHead from '@/components/ui/table-head.vue'
import TableHeader from '@/components/ui/table-header.vue'
import TableRow from '@/components/ui/table-row.vue'
import ChannelProbeCards from './ChannelProbeCards.vue'
import { useToast } from '@/composables/useToast'
import { useConfirm } from '@/composables/useConfirm'
import { log } from '@/utils/logger'
import { getErrorMessage } from '@/types/api-error'

const { success, error } = useToast()
const { confirm } = useConfirm()

/** Server-side cap on the history strip; kept in sync with `payload::HISTORY_CELLS`. */
const historyCells = 30

const overview = ref<ChannelProbeOverview | null>(null)
const loading = ref(false)
const keyword = ref('')
const kindFilter = ref('all')
const statusFilter = ref('all')
const runningIds = ref(new Set<string>())
const saving = ref(false)
const enrollOpen = ref(false)
const settingsOpen = ref(false)
const settingsTarget = ref<ChannelProbeTargetView | null>(null)
const settingsForm = ref({
  enabled: true,
  freq: 'hour',
  interval_n: 1,
  at_time: '18:00',
  week_days: '1',
  offset_minutes: 0,
  probe_message: '',
})

let pollTimer: number | undefined

const kindOptions = computed(() => [
  { value: 'all', label: t('ui.channelProbeAllKinds') },
  { value: 'channel', label: t('ui.channelProbeChannelKind') },
  { value: 'model', label: t('ui.channelProbeModelKind') },
])

const statusOptions = computed(() => [
  { value: 'all', label: t('ui.channelProbeAllStatuses') },
  { value: 'ok', label: t('ui.channelProbeStatusOk') },
  { value: 'warn', label: t('ui.channelProbeStatusWarn') },
  { value: 'bad', label: t('ui.channelProbeStatusBad') },
  { value: 'skip', label: t('ui.channelProbeStatusSkip') },
  { value: 'unknown', label: t('ui.channelProbeStatusUnknown') },
])

const freqOptions = computed(() => [
  { value: 'min', label: t('ui.channelProbeFreqOptionMin') },
  { value: 'hour', label: t('ui.channelProbeFreqOptionHour') },
  { value: 'day', label: t('ui.channelProbeFreqOptionDay') },
  { value: 'week', label: t('ui.channelProbeFreqOptionWeek') },
])

const tableView = ref(false)
const channelStates = ['ok', 'warn', 'bad'] as const
const channelChecks = computed(() => overview.value?.targets.filter(target => target.kind === 'channel').flatMap(target => target.history))
const distribution = computed(() => (['ok', 'warn', 'bad', 'skip', 'unknown'] as const).map(status => ({
  status, count: channelChecks.value?.filter(cell => cell.status === status).length,
})))
const availability = computed(() => {
  const measured = channelChecks.value?.filter(cell => channelStates.some(status => cell.status === status))
  if (!measured?.length) return null
  return (100 * measured.filter(cell => cell.status === 'ok').length / measured.length).toFixed(1)
})

const visibleTargets = computed(() => {
  const targets = overview.value?.targets ?? []
  const needle = keyword.value.trim().toLowerCase()
  return targets.filter((target) => {
    if (kindFilter.value !== 'all' && target.kind !== kindFilter.value) return false
    const status = target.last_status ?? 'unknown'
    if (statusFilter.value !== 'all' && status !== statusFilter.value) return false
    if (!needle) return true
    return [target.channel_name, target.channel_id, target.model_name, target.key_id]
      .filter(Boolean)
      .some(value => String(value).toLowerCase().includes(needle))
  })
})

function statusLabel(status: ChannelProbeStatus | null): string {
  switch (status) {
    case 'ok':
      return t('ui.channelProbeStatusOk')
    case 'warn':
      return t('ui.channelProbeStatusWarn')
    case 'bad':
      return t('ui.channelProbeStatusBad')
    case 'skip':
      return t('ui.channelProbeStatusSkip')
    default:
      return t('ui.channelProbeStatusUnknown')
  }
}

function statusDotClass(status: ChannelProbeStatus): string {
  if (status === 'ok') return 'bg-emerald-500'
  if (status === 'warn') return 'bg-amber-500'
  if (status === 'bad') return 'bg-red-500'
  if (status === 'skip') return 'bg-sky-500'
  return 'bg-muted-foreground/25'
}

function formatLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${ms}ms`
}

function formatNextDue(seconds: number): string {
  if (seconds <= 0) return t('ui.channelProbeNextRunIn', { value: t('ui.channelProbeDueNow') })
  if (seconds < 60) return t('ui.channelProbeNextRunIn', { value: `${seconds}s` })
  if (seconds < 3600) return t('ui.channelProbeNextRunIn', { value: `${Math.round(seconds / 60)}m` })
  if (seconds < 86400) return t('ui.channelProbeNextRunIn', { value: `${Math.round(seconds / 3600)}h` })
  return t('ui.channelProbeNextRunIn', { value: `${Math.round(seconds / 86400)}d` })
}

/** Tooltip for one history cell: that check's own result, and its own skip reason when it has one. */
const selectedCells = ref<Record<string, number>>({})
function cellTitle(target: ChannelProbeTargetView, cell: ChannelProbeHistoryCell): string {
  const at = new Date(cell.at_unix_secs * 1000).toLocaleString()
  if (cell.status === 'skip') {
    return [at, t(target.kind === 'model' ? 'ui.channelProbeModelSkipped' : 'ui.channelProbeStatusSkip'), cell.reason || t('ui.channelProbeSkipReasonUnknown')].join(' · ')
  }
  return `${at} · ${statusLabel(cell.status)}`
}

async function load() {
  loading.value = true
  try {
    overview.value = await fetchChannelProbeOverview()
  } catch (err) {
    error(t('ui.channelProbeLoadFailed'))
    log.error('加载渠道检验数据失败:', err)
  } finally {
    loading.value = false
  }
}

function onEnrolled() {
  enrollOpen.value = false
  success(t('ui.channelProbeEnrollSaved'))
  refresh()
}

function refresh() {
  void load()
}

async function runTarget(target: ChannelProbeTargetView) {
  runningIds.value = new Set([...runningIds.value, target.id])
  try {
    const result = await runChannelProbeTarget(target.id)
    success(t('ui.channelProbeRunFinished', { status: statusLabel(result.status) }))
    await load()
  } catch (err) {
    error(t('ui.channelProbeRunFailed'))
    log.error('运行渠道检验失败:', err)
  } finally {
    const next = new Set(runningIds.value)
    next.delete(target.id)
    runningIds.value = next
  }
}

function openSettings(target: ChannelProbeTargetView) {
  settingsTarget.value = target
  settingsForm.value = {
    enabled: target.enabled,
    freq: target.freq,
    interval_n: target.interval_n,
    at_time: target.at_time,
    week_days: target.week_days,
    offset_minutes: target.offset_minutes,
    probe_message: target.probe_message,
  }
  settingsOpen.value = true
}

async function saveSettings() {
  const target = settingsTarget.value
  if (!target || saving.value) return
  saving.value = true
  try {
    if (target.kind === 'model' && !target.enabled && settingsForm.value.enabled && !await confirm({
      title: t('ui.channelProbeModelEnableCostTitle', { model: target.model_name ?? '' }),
      message: t('ui.channelProbeModelRunCostHint'),
      confirmText: t('ui.channelProbeModelRunCostConfirm'),
      cancelText: t('ui.channelProbeCancel'),
      variant: 'warning',
    })) return
    await patchChannelProbeTarget(target.id, { ...settingsForm.value })
    success(t('ui.channelProbePatchSaved'))
    settingsOpen.value = false
    await load()
  } catch (err) {
    error(getErrorMessage(err, t('ui.channelProbePatchFailed')))
    log.error('保存渠道检验配置失败:', err)
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void load()
  // The overview is cheap and the page is a dashboard: poll while it is open so
  // a probe that fires elsewhere shows up without a manual refresh.
  pollTimer = window.setInterval(() => {
    if (document.hidden) return
    void load()
  }, 30_000)
})

onBeforeUnmount(() => {
  if (pollTimer) window.clearInterval(pollTimer)
})
</script>

<style scoped>
.probe-page { --surface: var(--card); --ink: var(--foreground); --ink-strong: var(--foreground); --ink-2: var(--foreground); --ink-muted: var(--muted-foreground); --border-soft: var(--border); --hover: var(--accent); --shadow: 0 1px 3px #0001; }
  .page-head {
    display: flex; align-items: flex-start; justify-content: space-between;
    gap: 16px; flex-wrap: wrap;
    padding-bottom: 18px; border-bottom: 1px solid var(--border-soft);
  }
  .page-title { font-size: 20px; font-weight: 600; letter-spacing: -.015em; margin: 0; }
  .page-sub { margin: 5px 0 0; font-size: 12.5px; color: var(--ink-muted); }
  .page-sub .ok { color: var(--ok-ink); font-weight: 500; }
  .page-sub .warn { color: var(--warn-ink); font-weight: 500; }
  .head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

  .btn {
    display: inline-flex; align-items: center; gap: 6px;
    height: 34px; padding: 0 12px; border-radius: 8px;
    border: 1px solid var(--border); background: var(--surface);
    font-size: 13px; color: var(--ink);
    transition: background .12s;
  }
  .btn:hover:not(:disabled) { background: var(--hover); }
  .btn:disabled { opacity: .5; }
  .btn svg { width: 14px; height: 14px; }
  .btn-primary {
    background: var(--primary); border-color: var(--primary); color: #fff; font-weight: 500;
  }
  .btn-primary:hover:not(:disabled) { filter: brightness(1.06); }
  .btn-icon { width: 34px; padding: 0; justify-content: center; }
  .btn-sm { height: 28px; font-size: 12px; padding: 0 9px; }

  .select {
    height: 34px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--surface); color: var(--ink); font-size: 13px;
    padding: 0 8px; font-family: inherit;
  }

  /* ============================================================
     卡片通用
     ============================================================ */
  .card {
    background: var(--surface); border: 1px solid var(--border-soft);
    border-radius: var(--radius); box-shadow: var(--shadow);
  }
  .card-head {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    padding: 13px 16px; border-bottom: 1px solid var(--border-soft);
  }
  .card-head h2 { font-size: 13.5px; font-weight: 600; margin: 0; }
  .card-head .hint { font-size: 12px; color: var(--ink-muted); }

  .global { margin-top: 18px; }
  .global-body { padding: 15px 16px; display: flex; flex-wrap: wrap; gap: 18px 28px; align-items: flex-end; }
  .field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
  .field[hidden] { display: none; }
  .field-label { font-size: 11.5px; color: var(--ink-muted); }
  .seg { display: inline-flex; flex-wrap: wrap; background: var(--surface-3); border-radius: 8px; padding: 2px; gap: 2px; max-width: 100%; }
  .kpi-row { margin-top: 18px; display: grid; gap: 12px; grid-template-columns: repeat(4, minmax(0,1fr)); }
  .tile { padding: 14px 15px 13px; }
  .tile-label { font-size: 12px; color: var(--ink-muted); }
  .tile-value {
    margin-top: 7px; font-size: 25px; font-weight: 600; letter-spacing: -.02em;
    color: var(--ink-strong); display: flex; align-items: baseline; gap: 6px;
  }
  .tile-value .unit { font-size: 13px; font-weight: 500; color: var(--ink-muted); }
  .tile-foot { margin-top: 6px; font-size: 11.5px; color: var(--ink-muted); }

  /* ============================================================
     整体可用率 + 分布
     ============================================================ */
  .overview { margin-top: 12px; padding: 17px 18px; display: flex; gap: 26px; align-items: center; flex-wrap: wrap; }
  .hero-fig { font-size: 50px; font-weight: 600; letter-spacing: -.03em; line-height: 1; color: var(--ink-strong); }
  .hero-cap { font-size: 12px; color: var(--ink-muted); margin-top: 6px; }
  .hero-wrap { min-width: 130px; }
  .dist { flex: 1; min-width: 260px; }
  .dist-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
  .dist-title { font-size: 12.5px; font-weight: 500; }
  .dist-note { font-size: 11.5px; color: var(--ink-muted); }
  .segbar { display: flex; height: 8px; gap: 2px; border-radius: 99px; overflow: hidden; }
  .segbar span { display: block; height: 100%; }
  .segbar span:first-child { border-radius: 99px 0 0 99px; }
  .segbar span:last-child  { border-radius: 0 99px 99px 0; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 11px; }
  .legend-item { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2); }
  .legend-item .n { color: var(--ink-muted); font-variant-numeric: tabular-nums; }
  .dot { width: 8px; height: 8px; border-radius: 99px; flex: 0 0 8px; }
  .list-head {
    margin-top: 26px; margin-bottom: 11px;
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .list-head h2 { font-size: 14px; font-weight: 600; margin: 0; }
  .list-head .meta { font-size: 12px; color: var(--ink-muted); }
  .list-head .acts { display: flex; align-items: center; gap: 8px; }
  .select { display: inline-flex; align-items: center; }
  .pending { font-size: 12px; color: var(--ink-muted); }
  .hero-fig small { font-size: 22px; color: var(--ink-muted); }
  .segbar { background: var(--muted); }
  .tile-value.ok { color: #047857; } .tile-value.warn { color: #b45309; } .tile-value.bad { color: #b91c1c; }
  :global(.dark) .tile-value.ok { color: #34d399; } :global(.dark) .tile-value.warn { color: #fbbf24; } :global(.dark) .tile-value.bad { color: #f87171; }
  .acts { flex-wrap: wrap; }
  @media (max-width: 760px) { .kpi-row { grid-template-columns: repeat(2,minmax(0,1fr)); } .dist { min-width: min(100%,260px); } }
</style>
