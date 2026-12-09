<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronRight, Search } from 'lucide-vue-next'
import type { ProbeCandidate, ProbeRunItem } from '@/api/channel-probe'
import { Badge } from '@/components/ui'
import { formatDuration, formatTime } from '@/utils/format'
import ChannelProbeModelDrawer from './ChannelProbeModelDrawer.vue'
import ProbeScopeEditor from './ProbeScopeEditor.vue'
import {
  groupProbeChannels,
  probeOutcomeBadgeVariant,
  scopeLabel,
  type ProbeModelGroup,
  type ProbeScopeTarget,
  type ProbeTargetRow,
} from './probeRoutes'

const props = defineProps<{
  targets: ProbeTargetRow[]
  runsByTarget: Record<string, ProbeRunItem[]>
  selected: Record<string, string>
  picked: Record<string, ProbeRunItem>
  running: Record<string, boolean>
  candidates: ProbeCandidate[]
}>()

const emit = defineEmits<{
  selectTarget: [rowKey: string, targetId: string]
  selectCell: [rowKey: string, run: ProbeRunItem]
  runNow: [target: ProbeTargetRow]
  saved: []
  history: [target: ProbeTargetRow]
}>()

const { t } = useI18n()
const rootRef = ref<HTMLElement | null>(null)
const openChannels = ref<Set<string>>(new Set())
const scopeQuery = ref('')
const archived = ref(false)
const editingChannel = ref('')
const historyOpen = ref(false)
const scopeDrafts = ref(new Map<string, ProbeScopeTarget[]>())

const activeDrawerModelKey = ref('')
const pendingDrawerModelKey = ref('')
let drawerReturnFocusEl: HTMLElement | null = null
let scopeReturnFocusEl: HTMLElement | null = null
let savedScrollTop = 0
let savedScrollY = 0

function draftKey(key: string) {
  return `${archived.value ? 'archived' : 'active'}:${key}`
}

function visibleTarget(target: ProbeTargetRow) {
  return archived.value ? target.status === 'archived' : target.status !== 'archived'
}

const visibleTargets = computed(() => props.targets.filter(visibleTarget))

const groups = computed(() => {
  const q = scopeQuery.value.trim().toLowerCase()
  return groupProbeChannels(visibleTargets.value).filter((group) => {
    if (!q) return true
    return (
      group.name.toLowerCase().includes(q)
      || String(group.channelId).includes(q)
      || group.models.some((m) => m.name.toLowerCase().includes(q))
    )
  })
})

const activeDrawerContext = computed<{ groupKey: string; model: ProbeModelGroup } | null>(() => {
  if (!activeDrawerModelKey.value) return null
  for (const group of groups.value) {
    const found = group.models.find((m) => m.key === activeDrawerModelKey.value)
    if (found) return { groupKey: group.key, model: found }
  }
  return null
})

const initialTarget = new URLSearchParams(window.location.search).get('target_id') ?? ''
const openedInitialTarget = ref(false)
watch(
  () => props.targets,
  (list) => {
    if (!initialTarget || openedInitialTarget.value || !list.length) return
    const match = list.find((item) => item.id === initialTarget)
    if (!match) return
    openedInitialTarget.value = true
    archived.value = match.status === 'archived'
    const filtered = list.filter((item) => (match.status === 'archived' ? item.status === 'archived' : item.status !== 'archived'))
    const group = groupProbeChannels(filtered).find((item) => item.targets.some((t) => t.id === initialTarget))
    if (!group) return
    openChannels.value = new Set([...openChannels.value, group.key])
    if (match.kind === 'model') {
      const modelGroup = group.models.find((m) => m.targets.some((t) => t.id === initialTarget))
      if (modelGroup) {
        emit('selectTarget', rowKey(match), match.id)
        activeDrawerModelKey.value = modelGroup.key
        return
      }
    }
    editingChannel.value = group.key
    historyOpen.value = false
  },
  { immediate: true },
)

watch([scopeQuery, archived], () => {
  editingChannel.value = ''
  historyOpen.value = false
  activeDrawerModelKey.value = ''
  pendingDrawerModelKey.value = ''
})

function rowKey(target: ProbeTargetRow) {
  return `${target.channel_id ?? ''}:${target.kind}:${target.model || '__channel__'}`
}

function toggle(set: Set<string>, key: string) {
  if (set.has(key)) set.delete(key)
  else set.add(key)
}

function chosen(targets: ProbeTargetRow[]) {
  if (!targets.length) return targets[0]
  const key = rowKey(targets[0])
  const id = props.selected[key]
  return targets.find((item) => item.id === id) ?? targets[0]
}

function runsFor(target: ProbeTargetRow) {
  return props.runsByTarget[target.id] ?? []
}

function statusOf(run?: ProbeRunItem) {
  if (!run) return 'unknown'
  if (run.outcome === 'ok') return 'ok'
  if (run.outcome === 'warn') return 'warn'
  if (run.outcome === 'skip') return 'skip'
  return 'bad'
}

function dotClass(state: string) {
  if (state === 'ok') return 'bg-emerald-500'
  if (state === 'warn') return 'bg-amber-500'
  if (state === 'bad') return 'bg-red-500'
  if (state === 'skip') return 'bg-slate-400 dark:bg-slate-500'
  return 'bg-muted-foreground/40'
}

function stripCellClass(run?: ProbeRunItem) {
  const state = statusOf(run)
  if (state === 'ok') return 'bg-emerald-500'
  if (state === 'warn') return 'bg-amber-500'
  if (state === 'bad') return 'bg-red-500'
  if (state === 'skip') return 'bg-slate-400 dark:bg-slate-500'
  return 'bg-foreground/10'
}

function strip(target: ProbeTargetRow) {
  const list = runsFor(target).slice(0, 30)
  const out: Array<ProbeRunItem | undefined> = []
  for (let i = 0; i < 30 - list.length; i += 1) out.push(undefined)
  return out.concat(list.slice().reverse())
}

function targetStats(targets: ProbeTargetRow[]) {
  let ok = 0
  let total = 0
  let worst: 'ok' | 'warn' | 'bad' | 'unknown' = 'unknown'
  for (const target of targets) {
    ok += target.ok_24h ?? 0
    total += target.total_24h ?? 0
    const s = statusOf(target.latest)
    if (s === 'bad') worst = 'bad'
    else if (s === 'warn' && worst !== 'bad') worst = 'warn'
    else if (s === 'ok' && worst === 'unknown') worst = 'ok'
  }
  return { ok, total, worst, pct: total ? Math.round((ok / total) * 100) : null }
}

function channelCounts(targets: ProbeTargetRow[]) {
  const keys = new Set(targets.map((item) => item.channel_key_id).filter(Boolean))
  const endpoints = new Set(targets.map((item) => item.endpoint_id).filter(Boolean))
  const models = new Set(targets.filter((item) => item.kind === 'model').map((item) => item.model).filter(Boolean))
  return { keys: keys.size, endpoints: endpoints.size, models: models.size }
}

function activeCell(target: ProbeTargetRow) {
  return props.picked[rowKey(target)] ?? target.latest
}

function outcomeText(outcome?: string) {
  if (outcome === 'ok') return t('admin.channelProbe.outcomeOk')
  if (outcome === 'warn') return t('admin.channelProbe.outcomeWarn')
  if (outcome === 'bad') return t('admin.channelProbe.outcomeBad')
  if (outcome === 'skip') return t('admin.channelProbe.outcomeSkip')
  return t('admin.channelProbe.noRuns')
}

function paused(target: ProbeTargetRow) {
  return target.status === 'paused'
}

function reasonText(run?: ProbeRunItem) {
  if (!run) return ''
  if (run.outcome === 'ok') return t('admin.channelProbe.statusPassed')
  return run.error_message || run.reason_code || run.outcome
}

function hint(target: ProbeTargetRow) {
  if (paused(target)) return t('admin.channelProbe.pausedHint')
  const run = target.latest
  if (!run) return t('admin.channelProbe.noRuns')
  if (run.outcome === 'ok') return `${t('admin.channelProbe.statusPassed')}${run.latency_ms ? ` · ${formatDuration(run.latency_ms)}` : ''}`
  return reasonText(run)
}

function targetsForStrip(target: ProbeTargetRow) {
  return props.targets.filter((item) => item.channel_id === target.channel_id && item.kind === target.kind && item.model === target.model)
}

function stripTitle(target: ProbeTargetRow, run?: ProbeRunItem) {
  if (!run) return t('admin.channelProbe.noRuns')
  return `${formatTime(run.finished_at)} · ${outcomeText(run.outcome)}${run.latency_ms ? ` · ${formatDuration(run.latency_ms)}` : ''} · ${scopeLabel(target, targetsForStrip(target))}`
}

function findScrollContainer(): HTMLElement | null {
  let cur = rootRef.value?.parentElement ?? null
  while (cur) {
    const style = window.getComputedStyle(cur)
    if (/(auto|scroll)/.test(style.overflowY)) return cur
    cur = cur.parentElement
  }
  return document.querySelector('main')
}

function captureScrollAndFocus(event?: Event) {
  const container = findScrollContainer()
  savedScrollTop = container ? container.scrollTop : 0
  savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0
  const target = (event?.currentTarget as HTMLElement | null) ?? (document.activeElement as HTMLElement | null)
  if (target instanceof HTMLElement) {
    drawerReturnFocusEl = target
  }
}

function openModelDrawer(modelKey: string, event?: Event) {
  captureScrollAndFocus(event)
  activeDrawerModelKey.value = modelKey
}

function restoreScrollAndFocus(focusTarget: HTMLElement | null) {
  void nextTick(() => {
    const container = findScrollContainer()
    if (container) container.scrollTop = savedScrollTop
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: savedScrollY })
    }
    if (focusTarget && document.contains(focusTarget)) {
      focusTarget.focus()
    }
  })
}

function closeModelDrawer() {
  activeDrawerModelKey.value = ''
  const focusTarget = drawerReturnFocusEl
  drawerReturnFocusEl = null
  restoreScrollAndFocus(focusTarget)
}

function openChannelScopeEditor(groupKey: string, history: boolean, event?: Event) {
  const target = (event?.currentTarget as HTMLElement | null) ?? (document.activeElement as HTMLElement | null)
  scopeReturnFocusEl = target instanceof HTMLElement ? target : null
  pendingDrawerModelKey.value = ''
  editingChannel.value = groupKey
  historyOpen.value = history
}

function openScopeFromDrawer(groupKey: string) {
  pendingDrawerModelKey.value = activeDrawerModelKey.value
  activeDrawerModelKey.value = ''
  editingChannel.value = groupKey
  historyOpen.value = false
}

function closeScopeEditor() {
  editingChannel.value = ''
  if (pendingDrawerModelKey.value) {
    const key = pendingDrawerModelKey.value
    pendingDrawerModelKey.value = ''
    const stillVisible = groups.value.some((group) => group.models.some((m) => m.key === key))
    if (stillVisible) {
      activeDrawerModelKey.value = key
      return
    }
    const focusTarget = drawerReturnFocusEl
    drawerReturnFocusEl = null
    restoreScrollAndFocus(focusTarget)
    return
  }
  const focusTarget = scopeReturnFocusEl
  scopeReturnFocusEl = null
  if (focusTarget && document.contains(focusTarget)) {
    void nextTick(() => focusTarget.focus())
  }
}
</script>

<template>
  <div ref="rootRef" class="channels flex flex-col gap-3">
    <div class="scope-search flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="relative flex-1 sm:max-w-sm">
        <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          v-model="scopeQuery"
          type="search"
          :placeholder="t('admin.channelProbe.searchAddedPlaceholder')"
          :aria-label="t('admin.channelProbe.searchAddedAria')"
          class="flex min-h-[44px] w-full rounded-lg border border-input bg-background py-2 pl-9 pr-3 text-base text-foreground ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-10 sm:text-sm"
        >
      </div>
      <div class="scope-tabs inline-flex w-full rounded-full bg-muted p-1 sm:w-auto">
        <button
          type="button"
          :aria-pressed="!archived"
          class="min-h-[44px] flex-1 rounded-full px-3.5 py-2 text-xs font-semibold transition-colors sm:min-h-8 sm:flex-none sm:py-1.5"
          :class="!archived ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
          @click="archived = false"
        >
          {{ t('admin.channelProbe.tabActivePaused') }}
        </button>
        <button
          type="button"
          :aria-pressed="archived"
          class="min-h-[44px] flex-1 rounded-full px-3.5 py-2 text-xs font-semibold transition-colors sm:min-h-8 sm:flex-none sm:py-1.5"
          :class="archived ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
          @click="archived = true"
        >
          {{ t('admin.channelProbe.tabArchived') }}
        </button>
      </div>
    </div>

    <div v-if="!groups.length" class="empty-scope rounded-xl border border-dashed border-border p-7 text-center text-sm text-muted-foreground">
      <p v-if="!targets.length">{{ t('admin.channelProbe.empty') }}</p>
      <p v-else>{{ archived ? t('admin.channelProbe.emptyArchived') : t('admin.channelProbe.emptyFiltered') }}</p>
    </div>

    <section
      v-for="group in groups"
      :key="group.key"
      class="ch overflow-hidden rounded-xl border border-border bg-card"
    >
      <header class="ch-head">
        <button
          type="button"
          class="ch-summary flex min-h-[44px] w-full items-center gap-3 px-4 py-3.5 text-left text-foreground transition-colors hover:bg-muted/30 sm:px-5"
          :aria-expanded="openChannels.has(group.key)"
          @click="toggle(openChannels, group.key)"
        >
          <span class="dot h-2.5 w-2.5 shrink-0 rounded-full" :class="dotClass(targetStats(group.targets).worst)" />
          <span class="ch-title min-w-0 flex-1">
            <strong class="block truncate text-sm font-semibold text-foreground sm:text-base">{{ group.name }}</strong>
            <small class="block truncate text-xs text-muted-foreground">
              {{ t('admin.channelProbe.channelSummaryMeta', {
                id: group.channelId ?? '-',
                keys: channelCounts(group.targets).keys,
                endpoints: channelCounts(group.targets).endpoints,
                models: channelCounts(group.targets).models,
              }) }}
            </small>
          </span>
          <span class="ch-meta shrink-0 text-right">
            <b class="pct block text-sm font-bold tabular-nums text-foreground sm:text-base">
              {{ targetStats(group.targets).pct !== null ? `${targetStats(group.targets).pct}%` : '—' }}
            </b>
            <small class="hidden text-xs tabular-nums text-muted-foreground sm:block">
              {{ t('admin.channelProbe.samples24h', { ok: targetStats(group.targets).ok, total: targetStats(group.targets).total }) }}
            </small>
          </span>
          <ChevronDown v-if="openChannels.has(group.key)" class="chev h-4 w-4 shrink-0 text-muted-foreground" />
          <ChevronRight v-else class="chev h-4 w-4 shrink-0 text-muted-foreground" />
        </button>
        <div class="ch-actions flex flex-wrap items-center gap-2 px-4 pb-3 sm:px-5">
          <button
            v-if="!archived"
            type="button"
            class="btn-link inline-flex min-h-[44px] items-center rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted sm:min-h-8"
            @click="openChannelScopeEditor(group.key, false, $event)"
          >
            {{ t('admin.channelProbe.editScope') }}
          </button>
          <button
            type="button"
            class="btn-link inline-flex min-h-[44px] items-center rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted sm:min-h-8"
            @click="openChannelScopeEditor(group.key, true, $event)"
          >
            {{ archived ? t('admin.channelProbe.viewArchivedHistory') : t('admin.channelProbe.viewHistory') }}
          </button>
        </div>
      </header>

      <div v-if="openChannels.has(group.key)" class="ch-body flex flex-col gap-3 border-t border-border p-4 sm:p-5">
        <div v-if="group.channels.length" class="scope flex flex-col gap-2.5 rounded-xl border border-border bg-muted/20 p-3 sm:p-4">
          <div class="row-head flex flex-wrap items-center gap-2 text-xs">
            <span class="row-title font-semibold text-foreground">{{ t('admin.channelProbe.channelScope') }}</span>
            <div class="tags flex flex-wrap gap-1.5">
              <button
                v-for="item in group.channels"
                :key="item.id"
                type="button"
                class="tag inline-flex min-h-[44px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors sm:min-h-8"
                :class="chosen(group.channels).id === item.id
                  ? 'active border-primary bg-primary/10 font-semibold text-foreground'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'"
                @click="emit('selectTarget', rowKey(item), item.id)"
              >
                <span class="dot h-2 w-2 shrink-0 rounded-full" :class="dotClass(statusOf(item.latest))" />
                <span>{{ scopeLabel(item, group.channels) }}</span>
              </button>
            </div>
          </div>
          <div v-for="scope in [chosen(group.channels)]" :key="scope.id" class="scope-row flex flex-col gap-2">
            <div class="strip grid grid-cols-30 gap-0.5 sm:gap-1" role="group" :aria-label="scopeLabel(scope, group.channels)">
              <button
                v-for="(run, idx) in strip(scope)"
                :key="`${scope.id}-${idx}`"
                type="button"
                class="strip-cell h-5 rounded-xs disabled:cursor-default disabled:opacity-45"
                :class="[
                  stripCellClass(run),
                  activeCell(scope)?.id === run?.id ? 'selected ring-2 ring-foreground ring-offset-1 ring-offset-card' : '',
                ]"
                :title="stripTitle(scope, run)"
                :disabled="!run"
                @click="run && emit('selectCell', rowKey(scope), run)"
              />
            </div>
            <div class="scope-foot flex flex-wrap items-center gap-2 text-xs">
              <span class="hint mr-auto text-muted-foreground">{{ hint(scope) }}</span>
              <button
                type="button"
                class="btn-link inline-flex min-h-[44px] items-center px-2 font-medium text-foreground underline-offset-4 hover:underline sm:min-h-8"
                @click="emit('history', scope)"
              >
                {{ t('admin.channelProbe.recentRuns') }}
              </button>
              <button
                type="button"
                class="btn-link inline-flex min-h-[44px] items-center px-2 font-medium text-foreground underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-8"
                :disabled="paused(scope) || running[scope.id]"
                @click="emit('runNow', scope)"
              >
                {{ t('admin.channelProbe.runNow') }}
              </button>
            </div>
          </div>
        </div>

        <!-- Level 2: Model Rows -->
        <div class="models flex flex-col gap-2">
          <div
            v-for="model in group.models"
            :key="model.key"
            class="model overflow-hidden rounded-xl border border-border bg-background/60 transition-colors hover:border-border/80"
          >
            <div class="model-top flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between sm:px-4">
              <button
                type="button"
                class="model-summary flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg"
                :aria-expanded="activeDrawerModelKey === model.key"
                @click="openModelDrawer(model.key, $event)"
              >
                <span class="dot h-2.5 w-2.5 shrink-0 rounded-full" :class="dotClass(targetStats(model.targets).worst)" />
                <strong class="min-w-0 flex-1 truncate font-mono text-sm font-semibold text-foreground">{{ model.name }}</strong>
                <Badge
                  v-if="chosen(model.targets).latest"
                  :variant="probeOutcomeBadgeVariant(chosen(model.targets).latest?.outcome)"
                  class="shrink-0"
                >
                  {{ outcomeText(chosen(model.targets).latest?.outcome) }}
                </Badge>
                <Badge v-else variant="secondary" class="shrink-0">
                  {{ t('admin.channelProbe.noRuns') }}
                </Badge>
                <span class="pct shrink-0 text-sm font-bold tabular-nums text-foreground">
                  {{ targetStats(model.targets).pct !== null ? `${targetStats(model.targets).pct}%` : '—' }}
                </span>
                <ChevronRight class="chev h-4 w-4 shrink-0 text-muted-foreground" />
              </button>

              <div class="tags flex flex-wrap items-center gap-1.5">
                <button
                  v-for="item in model.targets"
                  :key="item.id"
                  type="button"
                  class="tag inline-flex min-h-[44px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors sm:min-h-8"
                  :class="chosen(model.targets).id === item.id
                    ? 'active border-primary bg-primary/10 font-semibold text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:text-foreground'"
                  @click="emit('selectTarget', rowKey(item), item.id)"
                >
                  <span class="dot h-2 w-2 shrink-0 rounded-full" :class="dotClass(statusOf(item.latest))" />
                  <span>{{ scopeLabel(item, model.targets) }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <ProbeScopeEditor
        v-if="editingChannel === group.key"
        :open="true"
        :key="group.key + archived + historyOpen"
        :draft="scopeDrafts.get(draftKey(group.key))"
        :start-history="historyOpen"
        :targets="group.targets"
        :all-targets="targets"
        :initial="initialTarget"
        @preserve="scopeDrafts.set(draftKey(group.key), $event)"
        @discard="scopeDrafts.delete(draftKey(group.key))"
        @close="closeScopeEditor"
        @saved="emit('saved')"
      />
    </section>

    <!-- Level 3: Model Probe Detail Drawer -->
    <ChannelProbeModelDrawer
      :open="Boolean(activeDrawerContext)"
      :model="activeDrawerContext?.model ?? null"
      :runs-by-target="runsByTarget"
      :selected="selected"
      :picked="picked"
      :running="running"
      :close-on-backdrop="!editingChannel"
      :close-on-escape="!editingChannel"
      @close="closeModelDrawer"
      @select-target="(key, id) => emit('selectTarget', key, id)"
      @select-cell="(key, run) => emit('selectCell', key, run)"
      @run-now="(target) => emit('runNow', target)"
      @edit-scope="activeDrawerContext && openScopeFromDrawer(activeDrawerContext.groupKey)"
    >
      <template #deep="{ target }">
        <slot name="deep" :target="target" />
      </template>
    </ChannelProbeModelDrawer>
  </div>
</template>

<style scoped>
.grid-cols-30 {
  grid-template-columns: repeat(30, minmax(0, 1fr));
}
</style>
