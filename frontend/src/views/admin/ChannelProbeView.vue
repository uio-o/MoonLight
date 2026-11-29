<template>
  <PageContainer>
    <PageHeader
      :title="t('ui.channelProbeTitle')"
      :description="t('ui.channelProbeDescription')"
    >
      <template #actions>
        <Button @click="enrollOpen = true">{{ t('ui.channelProbeEnroll') }}</Button>
        <RefreshButton
          :loading="loading"
          :title="t('ui.refresh')"
          @click="refresh"
        />
      </template>
    </PageHeader>

    <div class="mt-6 space-y-5">
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card
          v-for="tile in tiles"
          :key="tile.key"
          variant="default"
          class="p-4"
        >
          <div class="flex items-center justify-between gap-3">
            <span class="text-sm text-muted-foreground">{{ tile.label }}</span>
            <span
              class="h-2.5 w-2.5 shrink-0 rounded-full"
              :class="statusDotClass(tile.worst)"
            />
          </div>
          <div class="mt-2 flex items-baseline gap-2">
            <span class="text-2xl font-semibold tabular-nums">{{ tile.healthy }}</span>
            <span class="text-sm text-muted-foreground">/ {{ tile.total }} {{ t('ui.channelProbeTargets') }}</span>
          </div>
          <p class="mt-1 text-xs text-muted-foreground">
            {{ t('ui.channelProbeStatusOk') }} {{ tile.ok }}
            <span class="mx-1">·</span>
            {{ t('ui.channelProbeStatusWarn') }} {{ tile.warn }}
            <span class="mx-1">·</span>
            {{ t('ui.channelProbeStatusBad') }} {{ tile.bad }}
            <span class="mx-1">·</span>
            {{ t('ui.channelProbeStatusSkip') }} {{ tile.skip }}
          </p>
        </Card>
      </div>

      <Card variant="default">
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
          <p v-if="!overview?.targets.length" class="mt-1 text-xs text-muted-foreground">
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
                  <Badge :variant="target.kind === 'channel' ? 'secondary' : 'outline'">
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
                  <span class="text-sm">{{ statusLabel(target.last_status) }}</span>
                </div>
                <div class="mt-0.5 text-xs text-muted-foreground">
                  <span v-if="target.last_latency_ms">{{ t('ui.channelProbeLatency', { value: formatLatency(target.last_latency_ms) }) }}</span>
                  <span v-else>{{ t('ui.channelProbeNeverRun') }}</span>
                </div>
                <div
                  v-if="target.consecutive_failures > 1"
                  class="mt-0.5 text-xs text-destructive"
                >
                  {{ t('ui.channelProbeConsecutiveFailures', { count: target.consecutive_failures }) }}
                </div>
              </TableCell>
              <TableCell>
                <div
                  class="flex items-center gap-0.5"
                  :title="historyTitle(target)"
                >
                  <span
                    v-for="(cell, index) in target.history"
                    :key="`${target.id}-${index}`"
                    class="h-4 w-1.5 rounded-sm"
                    :class="statusDotClass(cell.status)"
                  />
                  <span
                    v-for="index in Math.max(0, historyCells - target.history.length)"
                    :key="`${target.id}-pad-${index}`"
                    class="h-4 w-1.5 rounded-sm bg-muted"
                  />
                </div>
              </TableCell>
              <TableCell>
                <div class="text-sm">
                  {{ formatNextDue(target.next_due_in_seconds) }}
                </div>
                <div
                  v-if="target.last_reason"
                  class="mt-0.5 line-clamp-2 text-xs text-muted-foreground"
                >
                  {{ target.last_reason }}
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
        variant="default"
        class="p-5"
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

    <ChannelProbeEnrollDialog v-if="enrollOpen" @close="enrollOpen = false" @saved="onEnrolled" />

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
  type ChannelProbeStatus,
  type ChannelProbeTargetView,
} from '@/api/channel-probe'
import ChannelProbeEnrollDialog from './ChannelProbeEnrollDialog.vue'
import { PageContainer, PageHeader } from '@/components/layout'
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
import RefreshButton from '@/components/ui/refresh-button.vue'
import { useToast } from '@/composables/useToast'
import { log } from '@/utils/logger'
import { getErrorMessage } from '@/types/api-error'

const { success, error } = useToast()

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

interface ProbeTile {
  key: string
  label: string
  total: number
  healthy: number
  ok: number
  warn: number
  bad: number
  skip: number
  worst: ChannelProbeStatus
}

const tiles = computed<ProbeTile[]>(() => {
  const totals = overview.value?.totals
  const worstModel: ChannelProbeStatus = (totals?.model_bad ?? 0) > 0
    ? 'bad'
    : (totals?.model_warn ?? 0) > 0 ? 'warn'
      : (totals?.model_ok ?? 0) > 0 ? 'ok'
        : (totals?.model_skip ?? 0) > 0 ? 'skip' : 'unknown'
  return [
    {
      key: 'channel',
      label: t('ui.channelProbeChannelKind'),
      total: totals?.channel_total ?? 0,
      healthy: totals?.channel_ok ?? 0,
      ok: totals?.channel_ok ?? 0,
      warn: totals?.channel_warn ?? 0,
      bad: totals?.channel_bad ?? 0,
      skip: totals?.channel_skip ?? 0,
      worst: totals?.worst ?? 'unknown',
    },
    {
      key: 'model',
      label: t('ui.channelProbeModelKind'),
      total: totals?.model_total ?? 0,
      healthy: totals?.model_ok ?? 0,
      ok: totals?.model_ok ?? 0,
      warn: totals?.model_warn ?? 0,
      bad: totals?.model_bad ?? 0,
      skip: totals?.model_skip ?? 0,
      worst: worstModel,
    },
  ]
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

function historyTitle(target: ChannelProbeTargetView): string {
  if (target.history.length === 0) return t('ui.channelProbeNeverRun')
  const newest = target.history[0]
  return `${statusLabel(newest.status)} · ${new Date(newest.at_unix_secs * 1000).toLocaleString()}`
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
  if (!target) return
  saving.value = true
  try {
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
