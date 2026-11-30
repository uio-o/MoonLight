<script setup lang="ts">
import PelicanHistory from './PelicanHistory.vue'
import PelicanSettings from './PelicanSettings.vue'
import QuizSettings from './QuizSettings.vue'
import { computed, reactive } from 'vue'
import { createReusableTemplate } from '@vueuse/core'
import { ChevronDown } from 'lucide-vue-next'
import type { ChannelProbeStatus, ChannelProbeTargetView as Target } from '@/api/channel-probe'
import { useI18n } from '@/i18n'

const props = defineProps<{ targets: Target[]; runningIds: Set<string> }>()
const emit = defineEmits<{ run: [target: Target]; settings: [target: Target] }>()
const { t, locale } = useI18n()
const local = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const [DefineHistory, HistoryStrip] = createReusableTemplate<{ target: Target }>()
const [DefineDetails, TargetDetails] = createReusableTemplate<{ target: Target }>()

interface Group { key: string; name: string; channel?: Target; models: Target[] }
const groups = computed(() => {
  const scopes = new Map<string, Group>()
  for (const target of props.targets) {
    const key = JSON.stringify([target.channel_id, target.key_id, target.endpoint_id])
    const group: Group = scopes.get(key) ?? { key, name: target.channel_name, models: [] }
    if (target.kind === 'channel') group.channel = target
    else group.models.push(target)
    scopes.set(key, group)
  }
  return [...scopes.values()]
})
const openGroups = reactive(new Set<string>())
const openModels = reactive(new Set<string>())
function toggle(set: Set<string>, id: string) {
  if (set.has(id)) set.delete(id)
  else set.add(id)
}
const statusKeys = {
  ok: 'ui.channelProbeStatusOk', warn: 'ui.channelProbeStatusWarn', bad: 'ui.channelProbeStatusBad',
  skip: 'ui.channelProbeStatusSkip', unknown: 'ui.channelProbeStatusUnknown',
} as const
const status = (value?: ChannelProbeStatus | null) => t(statusKeys[value ?? 'unknown'])
const dates = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'short', timeStyle: 'medium' }))
const chronological = computed(() => new Map(props.targets.map(target => [target.id,
  [...target.history].sort((a, b) => a.at_unix_secs - b.at_unix_secs),
])))
const selectedCells = reactive(new Map<string, Target['history'][number]>())
function result(target: Target, value?: ChannelProbeStatus | null) {
  return target.kind === 'model' && value === 'skip' ? t('ui.channelProbeModelSkipped') : status(value)
}
function modelSummary(target: Target) {
  if (target.history.every(cell => cell.status === 'skip')) return local('最近30次检查未发起推理', 'No inference started in the last 30 checks')
  if (target.history.some(cell => cell.status === 'bad') && !target.history.some(cell => cell.status === 'ok' || cell.status === 'warn')) return local('最近30次检查暂无推理结果', 'No inference result in the last 30 checks')
  return ''
}
function cellTitle(target: Target, cell: Target['history'][number]): string {
  const at = dates.value.format(cell.at_unix_secs * 1000)
  if (cell.status === 'skip') {
    return [at, result(target, cell.status), cell.reason || t('ui.channelProbeSkipReasonUnknown')].join(' · ')
  }
  return `${at} · ${status(cell.status)}`
}
function healthyRate(target?: Target) {
  if (!target?.history.length) return '—'
  const healthy = target.history.filter(cell => cell.status === 'ok').length
  return (healthy / target.history.length).toLocaleString(locale.value, { style: 'percent', maximumFractionDigits: 1 })
}
function selectedTitle(target: Target) {
  const cell = selectedCells.get(target.id)
  return cell && target.history.includes(cell) ? cellTitle(target, cell) : ''
}
</script>

<template>
  <DefineHistory v-slot="{ target }">
    <div class="history">
      <div class="strip-cap">
        <span>{{ t('ui.channelProbeHistory') }}</span><span>{{ target.cadence_text }}</span>
      </div>
      <div
        v-if="target.history.length"
        class="strip"
      >
        <button
          v-for="(cell, i) in chronological.get(target.id)"
          :key="i"
          class="strip-cell"
          :class="[cell.status]"
          type="button"
          :title="cellTitle(target, cell)"
          :aria-label="cellTitle(target, cell)"
          @focus="selectedCells.set(target.id, cell)"
          @click="selectedCells.set(target.id, cell)"
        />
      </div>
      <span
        v-else
        class="muted"
      >{{ t('ui.channelProbeNeverRun') }}</span>
      <p v-if="target.last_status === 'skip'" class="muted">{{ result(target, 'skip') }} · {{ target.history[0]?.reason || t('ui.channelProbeSkipReasonUnknown') }}</p>
      <p v-if="selectedTitle(target)" class="muted" role="status">{{ selectedTitle(target) }}</p>
      <p v-if="target.kind === 'model' && target.history.length && modelSummary(target)" class="muted">{{ modelSummary(target) }}</p>
    </div>
  </DefineHistory>
  <DefineDetails v-slot="{ target }">
    <div class="detail-grid">
      <dl class="kv">
        <dt>{{ t('ui.channelProbeCadence') }}</dt><dd>{{ target.cadence_text }}</dd>
        <dt>{{ t('ui.channelProbeNextRun') }}</dt><dd>{{ !target.enabled ? local('已暂停', 'Paused') : target.next_due_in_seconds <= 0 ? t('ui.channelProbeDueNow') : t('ui.channelProbeNextRunIn', { value: `${target.next_due_in_seconds}s` }) }}</dd>
        <dt>{{ t('ui.channelProbeLastResult') }}</dt><dd>
          {{ result(target, target.last_status) }}<template v-if="target.last_latency_ms != null">
            · {{ target.last_latency_ms }} ms
          </template><template v-if="target.last_status_code != null">
            · HTTP {{ target.last_status_code }}
          </template>
        </dd>
        <template v-if="target.last_reason || target.last_status === 'skip'">
          <dt>{{ local('原因', 'Reason') }}</dt><dd>{{ target.last_status === 'skip' ? target.history[0]?.reason || t('ui.channelProbeSkipReasonUnknown') : target.last_reason }}</dd>
        </template>
        <template v-if="target.kind === 'model'">
          <dt>{{ t('ui.channelProbeProbeMessage') }}</dt><dd>{{ target.probe_message }}</dd>
        </template>
        <dt>{{ local('端点 / 密钥 ID', 'Endpoint / key ID') }}</dt><dd>{{ target.endpoint_id }} / {{ target.key_id }}</dd>
      </dl>
      <div>
        <div class="actions">
          <button
            type="button"
            :disabled="runningIds.has(target.id)"
            @click="emit('run', target)"
          >
            {{ t(runningIds.has(target.id) ? 'ui.channelProbeRunning' : 'ui.channelProbeRunNow') }}
          </button>
          <button
            type="button"
            @click="emit('settings', target)"
          >
            {{ t('ui.channelProbeDialogTitle') }}
          </button>
        </div>
        <p
          v-if="target.consecutive_failures"
          class="backoff"
        >
          {{ t('ui.channelProbeConsecutiveFailures', { count: target.consecutive_failures }) }}
        </p>
        <details
          v-if="target.history.length"
          class="recent"
        >
          <summary>{{ t('ui.channelProbeHistory') }} ({{ target.history.length }})</summary>
          <table>
            <thead><tr><th>{{ local('时间', 'Time') }}</th><th>{{ t('ui.channelProbeFilterStatus') }}</th><th>{{ local('原因', 'Reason') }}</th></tr></thead>
            <tbody>
              <tr
                v-for="(cell, i) in chronological.get(target.id)?.slice().reverse()"
                :key="i"
              >
                <td>{{ dates.format(cell.at_unix_secs * 1000) }}</td><td>{{ result(target, cell.status) }}</td><td class="why">{{ cell.status === 'skip' ? cell.reason || t('ui.channelProbeSkipReasonUnknown') : '' }}</td>
              </tr>
            </tbody>
          </table>
        </details>
      </div>
    </div>
  </DefineDetails>

  <div class="cards">
    <p
      v-if="!groups.length"
      class="muted"
    >
      {{ t('ui.channelProbeNoResults') }}
    </p>
    <section
      v-for="group in groups"
      :key="group.key"
      class="ch"
    >
      <button
        type="button"
        class="ch-summary"
        :aria-expanded="openGroups.has(group.key)"
        @click="toggle(openGroups, group.key)"
      >
        <span class="ch-name"><i
          class="dot"
          :class="[group.channel?.last_status ?? 'unknown']"
        /><span
          class="nm"
          :title="group.name"
        >{{ group.name }}</span></span>
        <span class="ch-cadence">{{ group.channel?.cadence_text }}<template v-if="group.channel"> · {{ status(group.channel.last_status) }}</template></span>
        <span class="avail"><b>{{ healthyRate(group.channel) }}</b>{{ local('近期健康率', 'Recent healthy rate') }}</span>
        <span class="ch-models"><span
          v-for="model in group.models"
          :key="model.id"
          class="chip"
          :title="`${model.model_name} · ${status(model.last_status)}`"
        ><i
          class="dot"
          :class="[model.last_status ?? 'unknown']"
        /><span class="nm">{{ model.model_name }}</span></span></span>
        <ChevronDown
          class="chevron"
          aria-hidden="true"
        />
      </button>
      <HistoryStrip
        v-if="group.channel"
        :target="group.channel"
      />
      <div
        v-if="openGroups.has(group.key)"
        class="ch-detail"
      >
        <div
          v-if="group.channel"
          class="detail-block"
        >
          <h3>{{ t('ui.channelProbeChannelKind') }}</h3><TargetDetails :target="group.channel" />
        </div>
        <div
          v-if="group.models.length"
          class="detail-block"
        >
          <h3>{{ t('ui.channelProbeModelKind') }}</h3>
          <div class="models">
            <article
              v-for="model in group.models"
              :key="model.id"
              class="model"
            >
              <button
                type="button"
                class="model-summary"
                :aria-expanded="openModels.has(model.id)"
                @click="toggle(openModels, model.id)"
              >
                <span class="ch-name"><i
                  class="dot"
                  :class="[model.last_status ?? 'unknown']"
                /><span
                  class="nm"
                  :title="model.model_name ?? ''"
                >{{ model.model_name }}</span></span>
                <span class="tag">{{ model.enabled ? result(model, model.last_status) : local('已暂停', 'Paused') }}</span>
                <span class="avail"><b>{{ healthyRate(model) }}</b>{{ local('近期健康率', 'Recent healthy rate') }}</span><ChevronDown
                  class="chevron"
                  aria-hidden="true"
                />
              </button>
              <HistoryStrip :target="model" />
              <div :class="{ 'model-detail': openModels.has(model.id) }">
                <QuizSettings :key="model.id + String(model.enabled)" :target-id="model.id" :enabled="model.enabled" :expanded="openModels.has(model.id)" />
                <template v-if="openModels.has(model.id)">
                <TargetDetails :target="model" />
                <PelicanHistory :target-id="model.id" />
                <PelicanSettings :key="model.id + String(model.enabled)" :target-id="model.id" :enabled="model.enabled" />
                </template>
              </div>
            </article>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* Channel/model layout and status strip from 渠道检验-UI样稿.html. */
.cards { container-type: inline-size; color: var(--foreground); }
.ch, .model { background: var(--card); border: 1px solid var(--border); overflow: hidden; }
.ch { margin-bottom: 10px; border-radius: 12px; }
.ch-summary, .model-summary { display: grid; align-items: center; width: 100%; border: 0; background: transparent; text-align: start; color: inherit; cursor: pointer; }
.ch-summary { grid-template-columns: minmax(170px,1.3fr) auto auto minmax(0,1fr) auto; gap: 16px; padding: 13px 16px; }
.model-summary { grid-template-columns: minmax(150px,1.5fr) auto auto auto; gap: 14px; padding: 10px 13px; }
button:hover { background: var(--accent); }
button:focus-visible, summary:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
.ch-name, .ch-models, .chip, .actions { display: flex; align-items: center; }
.ch-name { gap: 9px; min-width: 0; font-size: 13.5px; font-weight: 500; }
.nm { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ch-models, .actions { gap: 5px; flex-wrap: wrap; }
.chip, .tag { max-width: 100%; padding: 2px 8px; border-radius: 99px; font-size: 11.5px; }
.chip { gap: 5px; background: var(--muted); white-space: nowrap; }
.tag { border: 1px solid var(--border); white-space: nowrap; }
.dot { width: 8px; height: 8px; flex: none; border-radius: 50%; }
.chip .dot { width: 6px; height: 6px; }
.ok { background: #10b981; } .warn { background: #f59e0b; } .bad { background: #ef4444; }
.skip { background: repeating-linear-gradient(45deg,#f59e0b 0 3px,transparent 3px 6px); }
.unknown { background: #a9a7a0; } :global(.dark) .unknown { background: #6b6963; }
.chevron { width: 15px; height: 15px; } [aria-expanded=true] > .chevron { transform: rotate(180deg); }
.ch-cadence, .avail, .muted, .strip-cap, .deferred, .kv dt { color: var(--muted-foreground); font-size: 11.5px; }
.avail { text-align: end; } .avail b { display: block; color: var(--foreground); font-size: 15px; font-variant-numeric: tabular-nums; }
.history { padding: 0 16px 12px; } .strip-cap { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 5px; margin-bottom: 5px; }
/* 30 格时每格至少 12px，手机上才点得中；横向放不下就整条可滑。 */
.strip { display: flex; gap: 2px; height: 18px; overflow-x: auto; scrollbar-width: thin; }
.strip-cell { flex: 1 1 12px; min-width: 12px; border-radius: 2px; }
.strip-cell:hover { outline: 2px solid var(--card); outline-offset: -2px; }
.ch-detail, .model-detail { border-top: 1px solid var(--border); }
.ch-detail { padding: 15px 16px 17px; background: var(--background); }
.detail-block + .detail-block { margin-top: 16px; padding-top: 15px; border-top: 1px solid var(--border); }
h3 { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
.detail-grid { display: grid; gap: 18px; grid-template-columns: minmax(0,1fr) minmax(0,1.25fr); font-size: 12.5px; }
.kv { display: grid; grid-template-columns: auto 1fr; gap: 7px 16px; align-content: start; }
.kv dd { text-align: end; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.actions button { border: 1px solid var(--border); padding: 4px 9px; border-radius: 6px; }
.actions button:disabled { opacity: .55; }
.backoff, .recent, .deferred { margin-top: 12px; } .backoff { border-inline-start: 3px solid #f59e0b; padding-inline-start: 8px; }
.recent summary { cursor: pointer; } table { width: 100%; } th, td { padding: 4px; text-align: start; border-bottom: 1px solid var(--border); }
.why { color: var(--muted-foreground); }
.models { display: flex; flex-direction: column; gap: 8px; } .model { border-radius: 8px; } .model-detail { padding: 13px 14px 15px; }
.deferred { border-top: 1px solid var(--border); padding-top: 12px; }
@container (max-width: 680px) {
  .ch-summary, .model-summary { grid-template-columns: minmax(0,1fr) auto auto; gap: 7px; }
  .ch-name { grid-area: 1 / 1; } .avail { grid-area: 1 / 2; } .chevron { grid-area: 1 / 3; }
  .ch-cadence, .ch-models, .tag { grid-column: 1 / -1; justify-self: start; }
  .detail-grid { grid-template-columns: minmax(0,1fr); }
  /* 窄屏放不下 30 格就折行，保证每格都能看到、点得中，不需要横向滑。 */
  .strip { flex-wrap: wrap; overflow-x: visible; }
}
</style>
