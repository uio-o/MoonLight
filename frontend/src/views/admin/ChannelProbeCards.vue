<script setup lang="ts">
import ProbeScopeEditor from './ProbeScopeEditor.vue'
import PelicanHistory from './PelicanHistory.vue'
import PelicanSettings from './PelicanSettings.vue'
import QuizSettings from './QuizSettings.vue'
import ChannelProbeModelSettings from './ChannelProbeModelSettings.vue'
import ProbeSettingsToggle from './ProbeSettingsToggle.vue'
import { alias, endpoint, scopeOf, sampleRate, type Route } from './probeRoutes'
import type { ChannelProbeCandidate } from '@/api/channel-probe'
import { computed, reactive, ref, watch } from 'vue'
import { createReusableTemplate } from '@vueuse/core'
import { ChevronDown } from 'lucide-vue-next'
import type { ChannelProbeStatus, ChannelProbeTargetView as Target } from '@/api/channel-probe'
import { useI18n } from '@/i18n'

const props = defineProps<{ targets: Target[]; runningIds: Set<string>; candidates:ChannelProbeCandidate[]; now:number }>()
const emit = defineEmits<{ run: [target: Target]; settings: [target: Target]; saved:[] }>()
const { t, locale } = useI18n()
const local = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const [DefineHistory, HistoryStrip] = createReusableTemplate<{ target: Target }>()
const [DefineDetails, TargetDetails] = createReusableTemplate<{ target: Target }>()

interface Scope { key: string; name: string; targets: Target[] }
interface ChannelGroup { key: string; name: string; targets: Target[]; channels: Target[]; models: { name: string; targets: Target[] }[] }
function endpointLabel(target: Target) {
  return endpoint(scopeOf(target,props.candidates))
}
function scopeLabel(target: Target) {
  const name=endpointLabel(target)
  const ambiguous=props.targets.some(other=>other.channel_id===target.channel_id && other.key_id===target.key_id && other.endpoint_id!==target.endpoint_id && endpointLabel(other)===name)
  return `${alias(scopeOf(target,props.candidates))} · ${name}${ambiguous?` · ${target.endpoint_id}`:''}`
}
function scopeGroups(targets: Target[]): Scope[] {
  const map = new Map<string, Scope>()
  for (const target of targets) {
    const key = JSON.stringify([target.key_id, target.endpoint_id])
    const group = map.get(key) ?? { key, name: scopeLabel(target), targets: [] }
    group.targets.push(target)
    map.set(key, group)
  }
  return [...map.values()]
}
const search = ref('')
const archived = ref(false)
const editingChannel = ref('')
const historyOpen = ref(false)
const scopeDrafts = reactive(new Map<string, Route[]>())
const draftKey = (channel: string) => JSON.stringify([channel, archived.value])
const initialTarget = new URLSearchParams(window.location.search).get('target_id') ?? ''
watch(() => props.targets, targets => {
  const target = targets.find(item => item.id === initialTarget)
  if (target) { editingChannel.value = target.channel_id; archived.value = !!target.archived }
}, {immediate:true, once:props.targets.length > 0})
const groups = computed<ChannelGroup[]>(() => {
  const map = new Map<string, Target[]>()
  for (const target of props.targets) {
    if (!!target.archived !== archived.value || !target.channel_name.toLowerCase().includes(search.value.trim().toLowerCase())) continue
    const list = map.get(target.channel_id) ?? []
    list.push(target)
    map.set(target.channel_id, list)
  }
  return [...map.entries()].map(([key, targets]) => {
    const channels = targets.filter(target => target.kind === 'channel')
    const models = new Map<string, Target[]>()
    for (const target of targets.filter(target => target.kind === 'model')) {
      const list = models.get(target.model_name ?? '') ?? []
      list.push(target)
      models.set(target.model_name ?? '', list)
    }
    return { key, name: targets[0]?.channel_name || key, targets, channels, models: [...models.entries()].map(([name, list]) => ({ name, targets: list })) }
  })
})
const openGroups = reactive(new Set<string>())
const openModels = reactive(new Set<string>())
const editors=reactive(new Set<string>())
const active=reactive(new Map<string,string>())
const rowKey=(target:Target)=>JSON.stringify([target.channel_id,target.kind,target.model_name])
const chosen=(targets:Target[])=>targets.find(target=>active.get(rowKey(target))===target.id) ?? targets[0]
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
function selectModelRoute(target: Target) {
  active.set(rowKey(target),target.id)
  const latest = target.history[0]
  if (latest) selectedCells.set(target.id, latest)
}
function worstStatus(targets: Target | Target[]): ChannelProbeStatus {
  const statuses = (Array.isArray(targets) ? targets : [targets]).map(target => target.last_status ?? 'unknown')
  if (statuses.includes('bad')) return 'bad'
  if (statuses.includes('warn')) return 'warn'
  if (statuses.includes('ok')) return 'ok'
  if (statuses.includes('skip')) return 'skip'
  return 'unknown'
}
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
            :disabled="!target.enabled || runningIds.has(target.id)"
            @click="emit('run', target)"
          >
            {{ t(runningIds.has(target.id) ? 'ui.channelProbeRunning' : 'ui.channelProbeRunNow') }}
          </button>
          <button
            type="button"
            @click="active.set(rowKey(target),target.id);toggle(editors,rowKey(target))"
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
    <div class="scope-search"><input v-model="search" aria-label="查找已添加渠道" placeholder="查找已添加渠道"><button :aria-pressed="!archived" @click="archived=false">活动和已暂停</button><button :aria-pressed="archived" @click="archived=true">已移出</button></div>
    <p v-if="!groups.length" class="muted">{{ t('ui.channelProbeNoResults') }}</p>
    <section v-for="group in groups" :key="group.key" class="ch">
      <button type="button" class="ch-summary" :aria-expanded="openGroups.has(group.key)" @click="toggle(openGroups, group.key)">
        <span class="ch-name"><i class="dot" :class="[worstStatus(group.channels)]" /><span class="nm" :title="group.name">{{ group.name }}</span></span>
        <span class="ch-cadence">{{ new Set(group.targets.map(route=>route.key_id)).size }} 把密钥 · {{ new Set(group.targets.map(route=>endpointLabel(route))).size }} 种端点 · {{ group.models.length }} 个模型</span>
        <span class="avail"><b>{{ sampleRate(group.channels,now) }}</b>近24小时 · 成功/有效样本</span>
        <ChevronDown class="chevron" aria-hidden="true" />
      </button>
      <div class="scope-search"><button @click="historyOpen=archived; editingChannel = group.key">{{ archived ? '查看归档历史' : '编辑检测范围' }}</button><button v-if="!archived" @click="historyOpen=true; editingChannel=group.key">查看历史</button></div>
      <ProbeScopeEditor v-if="editingChannel===group.key" :open="true" :key="group.key+archived+historyOpen" :draft="scopeDrafts.get(draftKey(group.key))" :start-history="historyOpen" :targets="group.targets" :all-targets="targets" :initial="initialTarget" @preserve="scopeDrafts.set(draftKey(group.key), $event)" @discard="scopeDrafts.delete(draftKey(group.key))" @close="editingChannel=''" @saved="emit('saved')" />
      <div v-if="!archived && group.channels.length" class="channel-scopes">
        <div class="route-tabs"><button v-for="target in group.channels" :key="target.id" type="button" :aria-pressed="chosen(group.channels).id===target.id" @click="active.set(rowKey(target),target.id)">{{scopeLabel(target)}} · {{ target.enabled ? status(target.last_status) : '未启用' }}</button></div>
        <HistoryStrip :target="chosen(group.channels)" />
      </div>
      <div v-if="!archived && openGroups.has(group.key)" class="ch-detail">
        <div v-if="group.channels.length" class="detail-block">
          <h3>{{ t('ui.channelProbeChannelKind') }}</h3>
          <div v-for="scope in scopeGroups([chosen(group.channels)])" :key="scope.key" class="scope-detail">
            <h4>{{ scope.name }}</h4>
            <TargetDetails v-for="target in scope.targets" :key="target.id" :target="target" />
            <ChannelProbeModelSettings v-if="editors.has(rowKey(scope.targets[0])) && chosen(group.channels).id===scope.targets[0].id" :targets="group.channels" :initial="chosen(group.channels)" :candidates="candidates" @saved="emit('saved')" />
          </div>
        </div>
        <div v-if="group.models.length" class="detail-block">
          <h3>{{ t('ui.channelProbeModelKind') }}</h3>
          <div class="models">
            <article v-for="model in group.models" :key="`${group.key}:${model.name}`" class="model">
              <div class="model-row">
                <div class="model-summary" role="button" tabindex="0" :aria-expanded="openModels.has(`${group.key}:${model.name}`)" @click="toggle(openModels, `${group.key}:${model.name}`)" @keydown.enter="toggle(openModels, `${group.key}:${model.name}`)" @keydown.space.prevent="toggle(openModels, `${group.key}:${model.name}`)">
                  <span class="ch-name"><i class="dot" :class="[worstStatus(model.targets)]" /><span class="nm" :title="model.name">{{ model.name }}</span></span>
                  <span class="model-results">
                    <button v-for="target in model.targets" :key="target.id" type="button" class="tag" :aria-pressed="chosen(model.targets).id===target.id" @keydown.stop :title="scopeLabel(target)" @click.stop="selectModelRoute(target)">
                      {{ new Set(model.targets.map(r=>r.key_id)).size>1 ? scopeLabel(target) : endpointLabel(target) }} · {{ target.enabled ? result(target, target.last_status) : local('未启用', 'Not enabled') }}
                    </button>
                  </span>
                  <span class="avail"><b>{{ sampleRate(model.targets,now) }}</b>近24小时 · 成功/有效样本</span>
                  <ChevronDown class="chevron" aria-hidden="true" />
                </div>
                <ProbeSettingsToggle :expanded="editors.has(rowKey(chosen(model.targets)))" class="settings-button" @click="toggle(editors,rowKey(chosen(model.targets)))" />
              </div>
              <KeepAlive>
                <ChannelProbeModelSettings v-if="editors.has(rowKey(chosen(model.targets)))" :key="chosen(model.targets).id" :targets="model.targets" :initial="chosen(model.targets)" :candidates="candidates" @saved="emit('saved')" />
              </KeepAlive>
              <HistoryStrip :target="chosen(model.targets)" />
              <div v-if="openModels.has(`${group.key}:${model.name}`)" class="model-detail">
                <div v-for="target in [chosen(model.targets)]" :key="target.id" class="target-settings">
                  <h4>{{ scopeLabel(target) }}</h4>
                  <QuizSettings :key="target.id + String(target.enabled)" :target-id="target.id" :enabled="target.enabled" :expanded="true" />
                  <TargetDetails :target="target" />
                  <PelicanHistory :target-id="target.id" />
                  <PelicanSettings :key="target.id + String(target.enabled)" :target-id="target.id" :enabled="target.enabled" />
                </div>
              </div>
            </article>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.scope-search{display:flex;flex-wrap:wrap;gap:.5rem;padding:.5rem}.scope-search input,.scope-search button{padding:.4rem .7rem;border:1px solid var(--border);border-radius:.4rem}.scope-search button[aria-pressed=true]{color:var(--primary);font-weight:650}
.route-tabs {display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}.route-tabs button{border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:12px}.route-tabs [aria-pressed=true],.tag[aria-pressed=true]{border-color:var(--primary);color:var(--primary)}
/* Channel/model layout and status strip from 渠道检验-UI样稿.html. */
.cards { container-type: inline-size; color: var(--foreground); }
.ch, .model { background: var(--card); border: 1px solid var(--border); overflow: hidden; }
.ch { margin-bottom: 10px; border-radius: 12px; }
.ch-summary, .model-summary { display: grid; align-items: center; width: 100%; border: 0; background: transparent; text-align: start; color: inherit; cursor: pointer; }
.ch-summary { grid-template-columns: minmax(170px,1.3fr) auto auto auto; gap: 16px; padding: 13px 16px; }
.model-row { display: flex; align-items: stretch; border-bottom: 1px solid var(--border); }
.model-summary { grid-template-columns: minmax(150px,1.5fr) minmax(0,2fr) auto auto; gap: 14px; padding: 10px 13px; flex: 1; min-width: 0; }
.settings-button { flex: none; align-self: center; margin-right: 10px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground); }
.model-results { display: flex; flex-wrap: wrap; gap: 5px; justify-content: flex-end; }
.channel-scopes { padding: 0 16px 12px; } .scope-summary { margin-top: 8px; } .scope-summary strong { font-size: 12px; }
.scope-detail + .scope-detail { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--border); }
.target-settings { margin-top: 14px; padding: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--background); }
.target-settings + .target-settings { margin-top: 10px; }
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
  .ch-summary { grid-template-columns: minmax(0,1fr) auto auto; gap: 7px; }
  .ch-name { grid-area: 1 / 1; } .avail { grid-area: 1 / 2; } .chevron { grid-area: 1 / 3; }
  .ch-cadence, .ch-models, .tag { grid-column: 1 / -1; justify-self: start; }
  .model-summary { grid-template-columns: minmax(0,1fr) auto; gap: 7px; }
  .model-summary .chevron { grid-area: 1 / 2; }
  .model-summary .avail { grid-area: 2 / 1 / 3 / -1; text-align: start; }
  .model-summary .avail b { display: inline; margin-inline-end: 5px; }
  .model-results { grid-column: 1 / -1; grid-row: 3; justify-content: flex-start; min-width: 0; }
  .model-results .tag { white-space: normal; overflow-wrap: anywhere; text-align: start; }
  .settings-button { align-self: flex-start; margin: 6px 6px 0 0; }
  .detail-grid { grid-template-columns: minmax(0,1fr); }
  /* 窄屏放不下 30 格就折行，保证每格都能看到、点得中，不需要横向滑。 */
  .strip { flex-wrap: wrap; overflow-x: visible; }
}
</style>
