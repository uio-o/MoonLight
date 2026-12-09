<template>
  <div class="probe-page space-y-6">
    <PageHeader
      :title="t('admin.channelProbe.title')"
      :description="t('admin.channelProbe.subtitle')"
    >
      <template #actions>
        <div class="head-actions flex flex-wrap items-center gap-2 sm:gap-3">
          <Button
            v-if="overview?.enabled"
            type="button"
            variant="default"
            size="default"
            class="min-h-[44px] sm:min-h-9"
            :disabled="runningAll"
            @click="runAll"
          >
            <Play class="mr-1.5 h-4 w-4" />
            {{ t('admin.channelProbe.runAll') }}
          </Button>
          <Button
            v-if="overview?.enabled"
            type="button"
            variant="outline"
            size="default"
            class="min-h-[44px] sm:min-h-9"
            @click="enrollOpen = true"
          >
            <Plus class="mr-1.5 h-4 w-4" />
            {{ t('admin.channelProbe.addChannel') }}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="default"
            class="min-h-[44px] sm:min-h-9"
            :aria-pressed="tableView"
            @click="tableView = !tableView"
          >
            <LayoutGrid v-if="tableView" class="mr-1.5 h-4 w-4" />
            <Table2 v-else class="mr-1.5 h-4 w-4" />
            {{ tableView ? t('admin.channelProbe.cardView') : t('admin.channelProbe.tableView') }}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="default"
            class="min-h-[44px] sm:min-h-9"
            :disabled="loading"
            @click="refresh"
          >
            <RefreshCw :class="['mr-1.5 h-4 w-4', loading && 'animate-spin']" />
            {{ t('admin.channelProbe.refresh') }}
          </Button>
        </div>
      </template>
    </PageHeader>

    <Card v-if="overview && !overview.enabled" class="p-4 text-sm text-muted-foreground">
      <p>{{ t('admin.channelProbe.disabledBanner') }}</p>
    </Card>

    <Card v-if="overview?.enabled && overview.stale" class="border-amber-500/40 bg-amber-500/5 p-4 text-sm text-amber-800 dark:text-amber-200">
      <p>{{ t('admin.channelProbe.staleBanner') }}</p>
    </Card>

    <Card v-if="error" class="border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
      <p>{{ error }}</p>
    </Card>

    <section v-if="overview?.enabled" class="kpi-row grid grid-cols-2 gap-3 sm:grid-cols-5 sm:gap-4">
      <Card class="kpi p-4 sm:p-5">
        <span class="kpi-label text-xs font-medium text-muted-foreground sm:text-sm">{{ t('admin.channelProbe.kpi.channels') }}</span>
        <strong class="kpi-value mt-1 block text-xl font-bold tabular-nums text-foreground sm:text-2xl">{{ summary.channels }}</strong>
      </Card>
      <Card class="kpi p-4 sm:p-5">
        <span class="kpi-label text-xs font-medium text-muted-foreground sm:text-sm">{{ t('admin.channelProbe.kpi.models') }}</span>
        <strong class="kpi-value mt-1 block text-xl font-bold tabular-nums text-foreground sm:text-2xl">{{ summary.models }}</strong>
      </Card>
      <Card class="kpi p-4 sm:p-5">
        <span class="kpi-label text-xs font-medium text-muted-foreground sm:text-sm">{{ t('admin.channelProbe.kpi.routes') }}</span>
        <strong class="kpi-value mt-1 block text-xl font-bold tabular-nums text-foreground sm:text-2xl">{{ summary.routes }}</strong>
      </Card>
      <Card class="kpi p-4 sm:p-5">
        <span class="kpi-label text-xs font-medium text-muted-foreground sm:text-sm">{{ t('admin.channelProbe.kpi.enabled') }}</span>
        <strong class="kpi-value mt-1 block text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400 sm:text-2xl">{{ summary.enabled }}</strong>
      </Card>
      <Card class="kpi col-span-2 p-4 sm:col-span-1 sm:p-5">
        <span class="kpi-label text-xs font-medium text-muted-foreground sm:text-sm">{{ t('admin.channelProbe.kpi.paused') }}</span>
        <strong class="kpi-value mt-1 block text-xl font-bold tabular-nums text-amber-600 dark:text-amber-400 sm:text-2xl">{{ summary.paused }}</strong>
      </Card>
    </section>

    <Card v-if="overview?.enabled" class="overview p-4 sm:p-6 space-y-4">
      <div class="overview-head flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 class="text-base font-semibold text-foreground sm:text-lg">{{ t('admin.channelProbe.overview.title') }}</h2>
          <p class="mt-0.5 text-xs text-muted-foreground sm:text-sm">{{ t('admin.channelProbe.overview.subtitle') }}</p>
        </div>
        <div class="overview-rate text-right">
          <span class="rate-value block text-2xl font-bold tabular-nums text-foreground">{{ summary.rate === null ? '--' : `${summary.rate}%` }}</span>
          <span class="rate-label text-xs text-muted-foreground">{{ t('admin.channelProbe.overview.rate24h') }}</span>
        </div>
      </div>

      <div v-if="summary.total > 0" class="segbar flex h-2.5 overflow-hidden rounded-full bg-muted" role="img" :aria-label="t('admin.channelProbe.overview.title')">
        <span
          v-for="seg in segments"
          :key="seg.key"
          :class="segClass(seg.key)"
          :style="{ width: `${seg.pct}%` }"
        />
      </div>

      <div class="legend flex flex-wrap gap-3 text-xs text-muted-foreground">
        <span class="legend-item inline-flex items-center gap-1.5">
          <i class="h-2 w-2 rounded-full bg-emerald-500" />{{ t('admin.channelProbe.overview.passed') }} <span class="tabular-nums">{{ summary.ok }}</span>
        </span>
        <span class="legend-item inline-flex items-center gap-1.5">
          <i class="h-2 w-2 rounded-full bg-amber-500" />{{ t('admin.channelProbe.overview.degraded') }} <span class="tabular-nums">{{ summary.warn }}</span>
        </span>
        <span class="legend-item inline-flex items-center gap-1.5">
          <i class="h-2 w-2 rounded-full bg-red-500" />{{ t('admin.channelProbe.overview.failed') }} <span class="tabular-nums">{{ summary.bad }}</span>
        </span>
        <span class="legend-item inline-flex items-center gap-1.5">
          <i class="h-2 w-2 rounded-full bg-slate-400" />{{ t('admin.channelProbe.overview.skipped') }} <span class="tabular-nums">{{ summary.skip }}</span>
        </span>
        <span class="legend-item inline-flex items-center gap-1.5">
          <i class="h-2 w-2 rounded-full bg-muted-foreground/40" />{{ t('admin.channelProbe.overview.unrun') }} <span class="tabular-nums">{{ summary.unrun }}</span>
        </span>
        <span class="legend-item inline-flex items-center gap-1.5">
          <i class="h-2 w-2 rounded-full bg-muted-foreground/40" />{{ t('admin.channelProbe.overview.paused') }} <span class="tabular-nums">{{ summary.paused }}</span>
        </span>
      </div>

      <div class="channel-bars grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        <div v-for="item in channelRates" :key="item.key" class="channel-bar flex flex-col gap-2 rounded-xl border border-border p-3">
          <div class="channel-bar-head flex items-center justify-between gap-2 text-xs">
            <span class="channel-bar-name truncate font-medium text-foreground">{{ item.name }}</span>
            <span class="channel-bar-stat inline-flex shrink-0 items-baseline gap-1.5 tabular-nums">
              <strong class="channel-bar-pct text-foreground">{{ item.rate === null ? '--' : `${item.rate}%` }}</strong>
              <small class="channel-bar-count text-muted-foreground">{{ item.ok }}/{{ item.total }}</small>
            </span>
          </div>
          <div class="channel-bar-track h-1.5 overflow-hidden rounded-full bg-muted">
            <div
              class="channel-bar-fill h-full rounded-full"
              :class="barFillClass(item.tone)"
              :style="{ width: `${item.rate ?? 0}%` }"
            />
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
        <span>{{ t('admin.channelProbe.overview.note') }}</span>
        <div class="overview-meta flex flex-wrap gap-3 tabular-nums">
          <span v-if="overview.last_completed_at">{{ t('admin.channelProbe.lastCompletedAt', { time: formatTime(overview.last_completed_at) }) }}</span>
          <span>{{ t('admin.channelProbe.channelSamples24h', { ok: summary.ok, total: summary.total }) }}</span>
          <span v-if="overview.retention_days">{{ t('admin.channelProbe.retention', { days: overview.retention_days }) }}</span>
        </div>
      </div>
    </Card>

    <Card v-if="overview?.enabled && tableView" class="filters p-4">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label class="field flex flex-col gap-1.5 text-xs">
          <span class="font-medium text-muted-foreground">{{ t('admin.channelProbe.filters.search') }}</span>
          <Input
            v-model="filters.q"
            type="search"
            class="min-h-[44px] text-base sm:min-h-10 sm:text-sm"
            :placeholder="t('admin.channelProbe.filters.searchPlaceholder')"
          />
        </label>
        <label class="field flex flex-col gap-1.5 text-xs">
          <span class="font-medium text-muted-foreground">{{ t('admin.channelProbe.filters.kind') }}</span>
          <select
            v-model="filters.kind"
            class="min-h-[44px] w-full rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-10 sm:text-sm"
          >
            <option value="">{{ t('admin.channelProbe.filters.allKinds') }}</option>
            <option value="channel">{{ t('admin.channelProbe.kind.channel') }}</option>
            <option value="model">{{ t('admin.channelProbe.kind.model') }}</option>
          </select>
        </label>
        <label class="field flex flex-col gap-1.5 text-xs">
          <span class="font-medium text-muted-foreground">{{ t('admin.channelProbe.filters.status') }}</span>
          <select
            v-model="filters.status"
            class="min-h-[44px] w-full rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-10 sm:text-sm"
          >
            <option value="">{{ t('admin.channelProbe.filters.allStatuses') }}</option>
            <option value="active">{{ t('admin.channelProbe.status.active') }}</option>
            <option value="paused">{{ t('admin.channelProbe.status.paused') }}</option>
            <option value="archived">{{ t('admin.channelProbe.status.archived') }}</option>
          </select>
        </label>
        <label class="field flex flex-col gap-1.5 text-xs">
          <span class="font-medium text-muted-foreground">{{ t('admin.channelProbe.filters.outcome') }}</span>
          <select
            v-model="filters.outcome"
            class="min-h-[44px] w-full rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-10 sm:text-sm"
          >
            <option value="">{{ t('admin.channelProbe.filters.allOutcomes') }}</option>
            <option value="ok">{{ t('admin.channelProbe.outcomeOk') }}</option>
            <option value="warn">{{ t('admin.channelProbe.outcomeWarn') }}</option>
            <option value="bad">{{ t('admin.channelProbe.outcomeBad') }}</option>
            <option value="skip">{{ t('admin.channelProbe.outcomeSkip') }}</option>
          </select>
        </label>
      </div>
    </Card>

    <Card v-if="overview?.enabled && !tableView" class="list p-4 sm:p-5 space-y-4">
      <div class="list-head flex items-center justify-between gap-3">
        <h2 class="text-base font-semibold text-foreground sm:text-lg">{{ t('admin.channelProbe.targetsTitle') }}</h2>
        <span class="text-xs tabular-nums text-muted-foreground">{{ formatCount(visibleTargets.length) }}</span>
      </div>
      <p v-if="!visibleTargets.length && !enrollOpen" class="py-6 text-center text-sm text-muted-foreground">
        {{ t('admin.channelProbe.empty') }}
      </p>
      <ChannelProbeEnrollDialog v-if="enrollOpen" :targets="overview?.targets ?? []" @close="enrollOpen = false" @saved="refresh" />
      <ChannelProbeCards
        v-if="visibleTargets.length"
        :targets="visibleTargets"
        :runs-by-target="runsByTarget"
        :selected="selectedRoutes"
        :picked="pickedRuns"
        :running="runningTargets"
        :candidates="candidates"
        @select-target="selectTarget"
        @select-cell="selectCell"
        @run-now="runOne"
        @saved="refresh"
        @history="openHistory"
      >
        <template #deep="{ target }">
          <QuizSettings
            v-if="target.kind === 'model'"
            :key="`${target.id}-quiz-${deepVersion[target.id] ?? 0}`"
            :target="target"
            @saved="refresh"
            @ran="refresh"
          />
          <PelicanHistory
            v-if="target.kind === 'model'"
            :key="`${target.id}-pelican-history-${deepVersion[target.id] ?? 0}`"
            :target-id="target.id"
          />
          <PelicanSettings
            v-if="target.kind === 'model'"
            :key="`${target.id}-pelican-${deepVersion[target.id] ?? 0}`"
            :target="target"
            @saved="refresh"
            @ran="refresh"
          />
        </template>
      </ChannelProbeCards>
    </Card>

    <Card v-if="overview?.enabled && tableView" class="overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        <h2 class="text-base font-semibold text-foreground">{{ t('admin.channelProbe.targetsTitle') }}</h2>
        <span class="text-xs tabular-nums text-muted-foreground">{{ formatCount(filteredTargets.length) }}</span>
      </div>
      <div v-if="!filteredTargets.length" class="p-6 text-center text-sm text-muted-foreground">
        {{ t('admin.channelProbe.empty') }}
      </div>
      <div v-else class="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{{ t('admin.channelProbe.colChannel') }}</TableHead>
              <TableHead>{{ t('admin.channelProbe.colKind') }}</TableHead>
              <TableHead>{{ t('admin.channelProbe.colModel') }}</TableHead>
              <TableHead>{{ t('admin.channelProbe.colStatus') }}</TableHead>
              <TableHead>{{ t('admin.channelProbe.colLatest') }}</TableHead>
              <TableHead>{{ t('admin.channelProbe.col24h') }}</TableHead>
              <TableHead>{{ t('admin.channelProbe.colNextRun') }}</TableHead>
              <TableHead class="text-right">{{ t('admin.channelProbe.colActions') }}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <template v-for="target in filteredTargets" :key="target.id">
              <TableRow>
                <TableCell class="font-medium text-foreground">
                  {{ targetName(target) }}
                </TableCell>
                <TableCell>{{ kindLabel(target.kind) }}</TableCell>
                <TableCell class="font-mono text-xs">{{ target.model || '--' }}</TableCell>
                <TableCell>
                  <Badge :variant="probeStatusBadgeVariant(target.status)">
                    {{ statusLabel(target.status) }}
                  </Badge>
                </TableCell>
                <TableCell>
                  <div v-if="target.latest" class="latest-cell flex flex-wrap items-center gap-2">
                    <Badge :variant="probeOutcomeBadgeVariant(target.latest.outcome)">
                      {{ outcomeLabel(target.latest.outcome) }}
                    </Badge>
                    <span class="tabular-nums text-muted-foreground">{{ formatDuration(target.latest.latency_ms) }}</span>
                    <span v-if="target.latest.http_status" class="tabular-nums text-muted-foreground">{{ target.latest.http_status }}</span>
                  </div>
                  <span v-else class="text-muted-foreground">{{ t('admin.channelProbe.noRuns') }}</span>
                </TableCell>
                <TableCell class="tabular-nums text-muted-foreground">{{ target.ok_24h }}/{{ target.total_24h }}</TableCell>
                <TableCell class="tabular-nums text-muted-foreground">{{ formatTime(target.next_run_at) }}</TableCell>
                <TableCell>
                  <div class="flex flex-wrap justify-end gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      class="min-h-[44px] sm:min-h-8"
                      :disabled="target.status === 'paused' || runningTargets[target.id]"
                      @click="runOne(target)"
                    >
                      {{ t('admin.channelProbe.runNow') }}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      class="min-h-[44px] sm:min-h-8"
                      @click="openHistory(target)"
                    >
                      {{ t('admin.channelProbe.recentRuns') }}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      class="min-h-[44px] sm:min-h-8"
                      @click="toggleTargetStatus(target)"
                    >
                      {{ target.status === 'paused' ? t('admin.channelProbe.resume') : t('admin.channelProbe.pause') }}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      class="min-h-[44px] sm:min-h-8"
                      @click="openCadence(target)"
                    >
                      {{ t('admin.channelProbe.cadence') }}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      class="min-h-[44px] sm:min-h-8"
                      @click="removeTarget(target)"
                    >
                      {{ t('admin.channelProbe.remove') }}
                    </Button>
                    <ProbeSettingsToggle :expanded="tableSettingsId === target.id" @click="tableSettingsId = tableSettingsId === target.id ? '' : target.id" />
                  </div>
                </TableCell>
              </TableRow>
              <TableRow v-show="tableSettingsId === target.id">
                <TableCell :colspan="8">
                  <KeepAlive>
                    <ChannelProbeModelSettings v-if="tableSettingsId === target.id" :targets="[target]" :initial="target" :candidates="candidates" @saved="refresh" />
                  </KeepAlive>
                </TableCell>
              </TableRow>
            </template>
          </TableBody>
        </Table>
      </div>
    </Card>

    <Drawer :open="Boolean(historyTarget)" :title="t('admin.channelProbe.historyTitle')" :description="historyTargetLabel" @update:open="handleHistoryDrawerToggle">
      <div v-if="historyLoading" class="py-6 text-center text-sm text-muted-foreground">{{ t('admin.channelProbe.loading') }}</div>
      <div v-else-if="!historyRuns.length" class="py-6 text-center text-sm text-muted-foreground">{{ t('admin.channelProbe.noRuns') }}</div>
      <div v-else class="history-list space-y-2.5">
        <div v-for="run in historyRuns" :key="run.id" class="history-item rounded-xl border border-border p-3 space-y-1.5">
          <div class="history-top flex flex-wrap items-center gap-2 text-xs">
            <Badge :variant="probeOutcomeBadgeVariant(run.outcome)">{{ outcomeLabel(run.outcome) }}</Badge>
            <span class="tabular-nums text-muted-foreground">{{ formatTime(run.finished_at) }}</span>
            <span class="tabular-nums text-muted-foreground">{{ formatDuration(run.latency_ms) }}</span>
            <span v-if="run.http_status" class="tabular-nums text-muted-foreground">{{ run.http_status }}</span>
          </div>
          <p v-if="run.reason_code" class="text-xs text-muted-foreground">{{ run.reason_code }}</p>
          <p v-if="run.error_message" class="text-xs text-destructive">{{ run.error_message }}</p>
        </div>
      </div>
    </Drawer>

    <Dialog :open="Boolean(cadenceTarget)" @update:open="handleCadenceDialogToggle">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{{ t('admin.channelProbe.cadenceTitle') }}</DialogTitle>
          <DialogDescription>{{ cadenceTarget ? targetName(cadenceTarget) : '' }}</DialogDescription>
        </DialogHeader>
        <div class="space-y-3 py-2">
          <label class="flex flex-col gap-1.5 text-xs">
            <span class="font-medium text-muted-foreground">{{ t('admin.channelProbe.cadenceInterval') }}</span>
            <Input v-model.number="cadenceMinutes" type="number" min="5" max="1440" class="min-h-[44px] text-base sm:min-h-10 sm:text-sm" />
          </label>
          <div v-if="cadenceError" class="rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive">{{ cadenceError }}</div>
        </div>
        <DialogFooter class="gap-2">
          <Button variant="outline" class="min-h-[44px] sm:min-h-9" @click="cadenceTarget = null">{{ t('admin.channelProbe.cancel') }}</Button>
          <Button class="min-h-[44px] sm:min-h-9" :disabled="cadenceSaving" @click="saveCadence">{{ t('admin.channelProbe.save') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { LayoutGrid, Play, Plus, RefreshCw, Table2 } from 'lucide-vue-next'
import {
  deleteChannelProbeTarget,
  fetchChannelProbeCandidates,
  fetchChannelProbeOverview,
  fetchChannelProbeRuns,
  runAllChannelProbes,
  runChannelProbeTarget,
  updateChannelProbeTarget,
  type ProbeCandidate,
  type ProbeOverview,
  type ProbeRunItem,
  type ProbeTargetItem,
} from '@/api/channel-probe'
import { PageHeader } from '@/components/layout'
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Drawer,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui'
import { useConfirm } from '@/composables/useConfirm'
import { formatCount, formatDuration, formatTime } from '@/utils/format'
import ChannelProbeCards from './ChannelProbeCards.vue'
import ChannelProbeEnrollDialog from './ChannelProbeEnrollDialog.vue'
import ChannelProbeModelSettings from './ChannelProbeModelSettings.vue'
import PelicanHistory from './PelicanHistory.vue'
import PelicanSettings from './PelicanSettings.vue'
import ProbeSettingsToggle from './ProbeSettingsToggle.vue'
import QuizSettings from './QuizSettings.vue'
import {
  groupProbeChannels,
  probeOutcomeBadgeVariant,
  probeStatusBadgeVariant,
  targetChannelName,
} from './probeRoutes'

const { t } = useI18n()
const { confirm } = useConfirm()
const overview = ref<ProbeOverview | null>(null)
const candidates = ref<ProbeCandidate[]>([])
const loading = ref(false)
const runningAll = ref(false)
const runningTargets = ref<Record<string, boolean>>({})
const error = ref('')
const enrollOpen = ref(false)
const tableView = ref(false)
const tableSettingsId = ref('')
const deepVersion = ref<Record<string, number>>({})
const runsByTarget = ref<Record<string, ProbeRunItem[]>>({})
const selectedRoutes = ref<Record<string, string>>({})
const pickedRuns = ref<Record<string, ProbeRunItem>>({})
const historyTarget = ref<ProbeTargetItem | null>(null)
const historyRuns = ref<ProbeRunItem[]>([])
const historyLoading = ref(false)
const cadenceTarget = ref<ProbeTargetItem | null>(null)
const cadenceMinutes = ref(60)
const cadenceSaving = ref(false)
const cadenceError = ref('')
const filters = ref({
  q: '',
  kind: '',
  status: '',
  outcome: '',
})

const visibleTargets = computed(() => overview.value?.targets ?? [])

const filteredTargets = computed(() => {
  const q = filters.value.q.trim().toLowerCase()
  return visibleTargets.value.filter((target) => {
    if (filters.value.kind && target.kind !== filters.value.kind) return false
    if (filters.value.status && target.status !== filters.value.status) return false
    if (filters.value.outcome && target.latest?.outcome !== filters.value.outcome) return false
    if (!q) return true
    const text = `${targetName(target)} ${target.model} ${target.channel_id ?? ''}`.toLowerCase()
    return text.includes(q)
  })
})

const summary = computed(() => {
  const list = visibleTargets.value
  const active = list.filter((item) => item.status !== 'archived')
  const groups = groupProbeChannels(active)
  const models = new Set(active.filter((item) => item.kind === 'model').map((item) => `${item.channel_id ?? ''}:${item.model}`))
  let ok = 0
  let total = 0
  let warn = 0
  let bad = 0
  let skip = 0
  let unrun = 0
  let paused = 0
  for (const item of active) {
    ok += item.ok_24h ?? 0
    total += item.total_24h ?? 0
    if (item.status === 'paused') paused += 1
    if (!item.latest) unrun += 1
    else if (item.latest.outcome === 'warn') warn += 1
    else if (item.latest.outcome === 'bad') bad += 1
    else if (item.latest.outcome === 'skip') skip += 1
  }
  const latestOk = active.filter((item) => item.latest?.outcome === 'ok').length
  return {
    channels: groups.length,
    models: models.size,
    routes: active.length,
    enabled: active.filter((item) => item.status === 'active').length,
    paused,
    ok: latestOk,
    warn,
    bad,
    skip,
    unrun,
    total,
    rate: total > 0 ? Math.round((ok / total) * 100) : null,
  }
})

const segments = computed(() => {
  const total = summary.value.routes || 1
  return [
    { key: 'ok', pct: (summary.value.ok / total) * 100 },
    { key: 'warn', pct: (summary.value.warn / total) * 100 },
    { key: 'bad', pct: (summary.value.bad / total) * 100 },
    { key: 'skip', pct: (summary.value.skip / total) * 100 },
    { key: 'unrun', pct: (summary.value.unrun / total) * 100 },
  ].filter((item) => item.pct > 0)
})

const channelRates = computed(() =>
  groupProbeChannels(visibleTargets.value.filter((item) => item.status !== 'archived')).map((group) => {
    const ok = group.targets.reduce((acc, item) => acc + (item.ok_24h ?? 0), 0)
    const total = group.targets.reduce((acc, item) => acc + (item.total_24h ?? 0), 0)
    const rate = total > 0 ? Math.round((ok / total) * 100) : null
    return {
      key: group.key,
      name: group.name,
      ok,
      total,
      rate,
      tone: rate === null ? 'muted' : rate >= 95 ? 'ok' : rate >= 80 ? 'warn' : 'bad',
    }
  }),
)

const historyTargetLabel = computed(() => {
  if (!historyTarget.value) return ''
  const name = targetName(historyTarget.value)
  return historyTarget.value.model ? `${name} · ${historyTarget.value.model}` : name
})

function segClass(key: string) {
  if (key === 'ok') return 'bg-emerald-500'
  if (key === 'warn') return 'bg-amber-500'
  if (key === 'bad') return 'bg-red-500'
  if (key === 'skip') return 'bg-slate-400'
  return 'bg-muted-foreground/30'
}

function barFillClass(tone: string) {
  if (tone === 'ok') return 'bg-emerald-500'
  if (tone === 'warn') return 'bg-amber-500'
  if (tone === 'bad') return 'bg-red-500'
  return 'bg-muted-foreground/40'
}

function targetName(target: ProbeTargetItem) {
  return targetChannelName(target)
}

function kindLabel(kind: string) {
  return kind === 'model' ? t('admin.channelProbe.kind.model') : t('admin.channelProbe.kind.channel')
}

function statusLabel(status: string) {
  if (status === 'active') return t('admin.channelProbe.status.active')
  if (status === 'paused') return t('admin.channelProbe.status.paused')
  return t('admin.channelProbe.status.archived')
}

function outcomeLabel(outcome: string) {
  if (outcome === 'ok') return t('admin.channelProbe.outcomeOk')
  if (outcome === 'warn') return t('admin.channelProbe.outcomeWarn')
  if (outcome === 'skip') return t('admin.channelProbe.outcomeSkip')
  return t('admin.channelProbe.outcomeBad')
}

function rowKey(target: ProbeTargetItem) {
  return `${target.channel_id ?? ''}:${target.kind}:${target.model || '__channel__'}`
}

function selectTarget(key: string, targetId: string) {
  selectedRoutes.value = { ...selectedRoutes.value, [key]: targetId }
  void ensureTargetRuns(targetId)
}

function selectCell(key: string, run: ProbeRunItem) {
  pickedRuns.value = { ...pickedRuns.value, [key]: run }
}

async function ensureTargetRuns(targetId: string) {
  if (!targetId) return
  const runs = await fetchChannelProbeRuns({ target_id: targetId, limit: 30 })
  runsByTarget.value = { ...runsByTarget.value, [targetId]: runs }
}

async function refresh() {
  loading.value = true
  error.value = ''
  try {
    const [ov, cand] = await Promise.all([
      fetchChannelProbeOverview(),
      fetchChannelProbeCandidates(),
    ])
    overview.value = ov
    candidates.value = cand
    const activeIds = groupProbeChannels(ov.targets).flatMap((group) => [
      ...(group.channels[0] ? [selectedRoutes.value[rowKey(group.channels[0])] || group.channels[0].id] : []),
      ...group.models.map((m) => selectedRoutes.value[rowKey(m.targets[0])] || m.targets[0].id),
    ])
    const pairs = await Promise.all(activeIds.map(async (id) => [id, await fetchChannelProbeRuns({ target_id: id, limit: 30 })] as const))
    runsByTarget.value = Object.fromEntries(pairs)
    const nextDeep: Record<string, number> = {}
    for (const target of ov.targets) nextDeep[target.id] = (deepVersion.value[target.id] ?? 0) + 1
    deepVersion.value = nextDeep
  } catch (err) {
    error.value = err instanceof Error ? err.message : t('admin.channelProbe.loadError')
  } finally {
    loading.value = false
  }
}

async function runAll() {
  runningAll.value = true
  try {
    await runAllChannelProbes()
    await refresh()
  } catch (err) {
    error.value = err instanceof Error ? err.message : t('admin.channelProbe.runError')
  } finally {
    runningAll.value = false
  }
}

async function runOne(target: ProbeTargetItem) {
  runningTargets.value = { ...runningTargets.value, [target.id]: true }
  try {
    await runChannelProbeTarget(target.id)
    await refresh()
  } catch (err) {
    error.value = err instanceof Error ? err.message : t('admin.channelProbe.runError')
  } finally {
    const next = { ...runningTargets.value }
    delete next[target.id]
    runningTargets.value = next
  }
}

async function openHistory(target: ProbeTargetItem) {
  historyTarget.value = target
  historyLoading.value = true
  try {
    historyRuns.value = await fetchChannelProbeRuns({ target_id: target.id, limit: 30 })
  } finally {
    historyLoading.value = false
  }
}

function handleHistoryDrawerToggle(open: boolean) {
  if (!open) {
    historyTarget.value = null
    historyRuns.value = []
  }
}

async function toggleTargetStatus(target: ProbeTargetItem) {
  const next = target.status === 'paused' ? 'active' : 'paused'
  await updateChannelProbeTarget(target.id, { status: next })
  await refresh()
}

function openCadence(target: ProbeTargetItem) {
  cadenceTarget.value = target
  cadenceMinutes.value = target.cadence_minutes
  cadenceError.value = ''
}

function handleCadenceDialogToggle(open: boolean) {
  if (!open) {
    cadenceTarget.value = null
  }
}

async function saveCadence() {
  if (!cadenceTarget.value) return
  cadenceSaving.value = true
  cadenceError.value = ''
  try {
    await updateChannelProbeTarget(cadenceTarget.value.id, { cadence_minutes: Number(cadenceMinutes.value) })
    cadenceTarget.value = null
    await refresh()
  } catch (err) {
    cadenceError.value = err instanceof Error ? err.message : t('admin.channelProbe.saveError')
  } finally {
    cadenceSaving.value = false
  }
}

async function removeTarget(target: ProbeTargetItem) {
  const ok = await confirm({
    title: t('admin.channelProbe.removeConfirmTitle'),
    description: t('admin.channelProbe.removeConfirmDescription', { name: targetName(target) }),
    variant: 'destructive',
  })
  if (!ok) return
  await deleteChannelProbeTarget(target.id)
  await refresh()
}

onMounted(() => {
  void refresh()
})
</script>
