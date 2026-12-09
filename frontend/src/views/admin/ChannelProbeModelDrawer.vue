<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Play, SlidersHorizontal, History } from 'lucide-vue-next'
import type { ProbeRunItem } from '@/api/channel-probe'
import { Badge, Button, Drawer } from '@/components/ui'
import { formatDuration, formatTime } from '@/utils/format'
import {
  probeOutcomeBadgeVariant,
  probeRowKey,
  probeStatusBadgeVariant,
  scopeLabel,
  targetChannelName,
  type ProbeModelGroup,
  type ProbeTargetRow,
} from './probeRoutes'

const props = defineProps<{
  open: boolean
  model: ProbeModelGroup | null
  runsByTarget: Record<string, ProbeRunItem[]>
  selected: Record<string, string>
  picked: Record<string, ProbeRunItem>
  running: Record<string, boolean>
  closeOnBackdrop?: boolean
  closeOnEscape?: boolean
}>()

const emit = defineEmits<{
  close: []
  selectTarget: [rowKey: string, targetId: string]
  selectCell: [rowKey: string, run: ProbeRunItem]
  runNow: [target: ProbeTargetRow]
  editScope: []
}>()

const { t } = useI18n()
const showRunsTable = ref(true)

const activeTarget = computed<ProbeTargetRow | null>(() => {
  const targets = props.model?.targets ?? []
  if (!targets.length) return null
  const key = probeRowKey(targets[0])
  const id = props.selected[key]
  return targets.find((item) => item.id === id) ?? targets[0]
})

const channelName = computed(() => (activeTarget.value ? targetChannelName(activeTarget.value) : ''))

const currentRouteLabel = computed(() => {
  if (!activeTarget.value || !props.model) return ''
  return scopeLabel(activeTarget.value, props.model.targets)
})

const runs = computed<ProbeRunItem[]>(() => {
  if (!activeTarget.value) return []
  return props.runsByTarget[activeTarget.value.id] ?? []
})

const stripCells = computed(() => {
  const list = runs.value.slice(0, 30)
  const out: Array<ProbeRunItem | undefined> = []
  for (let i = 0; i < 30 - list.length; i += 1) out.push(undefined)
  return out.concat(list.slice().reverse())
})

const activeCell = computed<ProbeRunItem | undefined>(() => {
  if (!activeTarget.value) return undefined
  return props.picked[probeRowKey(activeTarget.value)] ?? activeTarget.value.latest ?? undefined
})

function statusClass(run?: ProbeRunItem) {
  if (!run) return 'bg-foreground/10'
  if (run.outcome === 'ok') return 'bg-emerald-500'
  if (run.outcome === 'warn') return 'bg-amber-500'
  if (run.outcome === 'skip') return 'bg-slate-400 dark:bg-slate-500'
  return 'bg-red-500'
}

function dotClass(run?: ProbeRunItem | null) {
  if (!run) return 'bg-muted-foreground/40'
  if (run.outcome === 'ok') return 'bg-emerald-500'
  if (run.outcome === 'warn') return 'bg-amber-500'
  if (run.outcome === 'skip') return 'bg-slate-400'
  return 'bg-red-500'
}

function outcomeText(outcome?: string) {
  if (outcome === 'ok') return t('admin.channelProbe.outcomeOk')
  if (outcome === 'warn') return t('admin.channelProbe.outcomeWarn')
  if (outcome === 'bad') return t('admin.channelProbe.outcomeBad')
  if (outcome === 'skip') return t('admin.channelProbe.outcomeSkip')
  return t('admin.channelProbe.noRuns')
}

function statusText(status?: string) {
  if (status === 'active') return t('admin.channelProbe.status.active')
  if (status === 'paused') return t('admin.channelProbe.status.paused')
  return t('admin.channelProbe.status.archived')
}

function reasonText(run?: ProbeRunItem) {
  if (!run) return '--'
  if (run.error_message) return run.error_message
  if (run.reason_code) return run.reason_code
  return '--'
}

function stripTitle(run?: ProbeRunItem) {
  if (!run || !activeTarget.value || !props.model) return t('admin.channelProbe.noRuns')
  return `${formatTime(run.finished_at)} · ${outcomeText(run.outcome)}${run.latency_ms ? ` · ${formatDuration(run.latency_ms)}` : ''} · ${scopeLabel(activeTarget.value, props.model.targets)}`
}
</script>

<template>
  <Drawer
    :open="open && Boolean(model && activeTarget)"
    layout="column"
    :title="model?.name || ''"
    :description="channelName"
    :close-on-backdrop="closeOnBackdrop ?? true"
    :close-on-escape="closeOnEscape ?? true"
    :restore-focus="false"
    @update:open="(val) => { if (!val) emit('close') }"
  >
    <template #header>
      <div v-if="model && activeTarget" class="min-w-0 space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium text-muted-foreground">{{ channelName }}</span>
          <Badge :variant="probeStatusBadgeVariant(activeTarget.status)">
            {{ statusText(activeTarget.status) }}
          </Badge>
        </div>
        <h2 class="truncate text-lg font-semibold text-foreground">
          {{ model.name }}
        </h2>
        <p class="truncate text-xs text-muted-foreground">
          {{ t('admin.channelProbe.currentRoute') }}：{{ currentRouteLabel }}
        </p>
      </div>
    </template>

    <div v-if="model && activeTarget" class="model-drawer-body space-y-5">
      <!-- Route Switcher -->
      <section class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {{ t('admin.channelProbe.switchRoute') }}
          </span>
          <span class="text-xs tabular-nums text-muted-foreground">
            {{ activeTarget.ok_24h }}/{{ activeTarget.total_24h }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2" role="group" :aria-label="t('admin.channelProbe.switchRoute')">
          <button
            v-for="item in model.targets"
            :key="item.id"
            type="button"
            :aria-pressed="item.id === activeTarget.id"
            class="inline-flex min-h-[44px] items-center gap-2 rounded-full border px-3.5 py-2 text-xs font-medium transition-colors sm:min-h-9 sm:px-3 sm:py-1.5"
            :class="item.id === activeTarget.id
              ? 'border-primary bg-primary/10 text-foreground font-semibold'
              : 'border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground'"
            @click="emit('selectTarget', probeRowKey(item), item.id)"
          >
            <span class="h-2 w-2 shrink-0 rounded-full" :class="dotClass(item.latest)" />
            <span>{{ scopeLabel(item, model.targets) }}</span>
          </button>
        </div>
      </section>

      <!-- Route Summary & Actions -->
      <section class="rounded-xl border border-border bg-muted/20 p-4 space-y-3">
        <div class="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
          <div>
            <span class="block text-muted-foreground">{{ t('admin.channelProbe.cadence') }}</span>
            <strong class="mt-0.5 block tabular-nums text-foreground">{{ activeTarget.cadence_minutes }}m</strong>
          </div>
          <div>
            <span class="block text-muted-foreground">{{ t('admin.channelProbe.colNextRun') }}</span>
            <strong class="mt-0.5 block tabular-nums text-foreground">{{ formatTime(activeTarget.next_run_at) }}</strong>
          </div>
          <div class="col-span-2 sm:col-span-1">
            <span class="block text-muted-foreground">{{ t('admin.channelProbe.colLatest') }}</span>
            <div class="mt-0.5 flex flex-wrap items-center gap-1.5">
              <template v-if="activeCell">
                <Badge :variant="probeOutcomeBadgeVariant(activeCell.outcome)">
                  {{ outcomeText(activeCell.outcome) }}
                </Badge>
                <span v-if="activeCell.latency_ms" class="tabular-nums text-foreground">
                  {{ formatDuration(activeCell.latency_ms) }}
                </span>
                <span v-if="activeCell.http_status" class="tabular-nums text-muted-foreground">
                  {{ activeCell.http_status }}
                </span>
              </template>
              <span v-else class="text-muted-foreground">{{ t('admin.channelProbe.noRuns') }}</span>
            </div>
          </div>
        </div>

        <p v-if="activeCell && activeCell.outcome !== 'ok' && (activeCell.error_message || activeCell.reason_code)" class="text-xs text-destructive">
          {{ reasonText(activeCell) }}
        </p>

        <div class="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            variant="default"
            size="default"
            class="min-h-[44px] sm:min-h-9"
            :disabled="activeTarget.status === 'paused' || Boolean(running[activeTarget.id])"
            @click="emit('runNow', activeTarget)"
          >
            <Play class="mr-1.5 h-3.5 w-3.5" />
            {{ t('admin.channelProbe.runNow') }}
          </Button>
          <Button
            v-if="activeTarget.status !== 'archived'"
            type="button"
            variant="outline"
            size="default"
            class="min-h-[44px] sm:min-h-9"
            @click="emit('editScope')"
          >
            <SlidersHorizontal class="mr-1.5 h-3.5 w-3.5" />
            {{ t('admin.channelProbe.editScope') }}
          </Button>
        </div>
      </section>

      <!-- Recent 30 Checks -->
      <section class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-foreground">
            {{ t('admin.channelProbe.recentRuns') }}
          </h3>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="min-h-[44px] sm:min-h-8 text-xs"
            :aria-expanded="showRunsTable"
            @click="showRunsTable = !showRunsTable"
          >
            <History class="mr-1.5 h-3.5 w-3.5" />
            {{ t('admin.channelProbe.historyTitle') }} ({{ runs.length }})
          </Button>
        </div>

        <div class="grid grid-cols-30 gap-0.5 sm:gap-1" role="group" :aria-label="`${model.name} ${currentRouteLabel}`">
          <button
            v-for="(run, idx) in stripCells"
            :key="`${activeTarget.id}-${idx}`"
            type="button"
            class="strip-cell h-7 rounded-xs transition-opacity disabled:cursor-default disabled:opacity-45 sm:h-6"
            :class="[
              statusClass(run),
              activeCell?.id && run?.id === activeCell.id ? 'ring-2 ring-foreground ring-offset-1 ring-offset-card selected' : '',
            ]"
            :title="stripTitle(run)"
            :aria-label="stripTitle(run)"
            :disabled="!run"
            @click="run && emit('selectCell', probeRowKey(activeTarget), run)"
          />
        </div>

        <div v-if="activeCell" class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span class="tabular-nums">{{ formatTime(activeCell.finished_at) }}</span>
          <span>{{ outcomeText(activeCell.outcome) }}<template v-if="activeCell.latency_ms"> · {{ formatDuration(activeCell.latency_ms) }}</template></span>
        </div>
        <p v-else class="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
          {{ t('admin.channelProbe.noRuns') }}
        </p>

        <div v-if="showRunsTable" class="history overflow-x-auto rounded-lg border border-border">
          <p v-if="!runs.length" class="p-4 text-center text-xs text-muted-foreground">
            {{ t('admin.channelProbe.noRuns') }}
          </p>
          <table v-else class="w-full border-collapse text-left text-xs">
            <thead class="bg-muted/40 text-muted-foreground">
              <tr>
                <th class="px-3 py-2 font-medium">{{ t('admin.channelProbe.colTime') }}</th>
                <th class="px-3 py-2 font-medium">{{ t('admin.channelProbe.colOutcome') }}</th>
                <th class="px-3 py-2 font-medium">{{ t('admin.channelProbe.colLatency') }}</th>
                <th class="px-3 py-2 font-medium">{{ t('admin.channelProbe.colHttp') }}</th>
                <th class="px-3 py-2 font-medium">{{ t('admin.channelProbe.colReason') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border">
              <tr v-for="run in runs.slice(0, 30)" :key="run.id" class="hover:bg-muted/20">
                <td class="whitespace-nowrap px-3 py-2 tabular-nums">{{ formatTime(run.finished_at) }}</td>
                <td class="px-3 py-2">
                  <Badge :variant="probeOutcomeBadgeVariant(run.outcome)">{{ outcomeText(run.outcome) }}</Badge>
                </td>
                <td class="whitespace-nowrap px-3 py-2 tabular-nums">{{ run.latency_ms ? formatDuration(run.latency_ms) : '--' }}</td>
                <td class="whitespace-nowrap px-3 py-2 tabular-nums">{{ run.http_status ?? '--' }}</td>
                <td class="max-w-[180px] truncate px-3 py-2 text-muted-foreground" :title="reasonText(run)">{{ reasonText(run) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Deep Probes -->
      <section class="space-y-3 border-t border-border pt-4">
        <h3 class="text-sm font-semibold text-foreground">
          {{ t('admin.channelProbe.deepProbesTitle') }}
        </h3>
        <div class="space-y-4">
          <slot name="deep" :target="activeTarget" />
        </div>
      </section>
    </div>
  </Drawer>
</template>

<style scoped>
.grid-cols-30 {
  grid-template-columns: repeat(30, minmax(0, 1fr));
}
</style>
