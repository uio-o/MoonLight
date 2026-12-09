<script setup lang="ts">
import ProbeScopeEditor from './ProbeScopeEditor.vue'
import ChannelProbeModelDrawer from './ChannelProbeModelDrawer.vue'
import ChannelProbeModelSettings from './ChannelProbeModelSettings.vue'
import ProbeSettingsToggle from './ProbeSettingsToggle.vue'
import { alias, endpoint, scopeOf, sampleRate, type Route } from './probeRoutes'
import type { ChannelProbeCandidate } from '@/api/channel-probe'
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import { createReusableTemplate } from '@vueuse/core'
import { ChevronDown, ChevronRight } from 'lucide-vue-next'
import Button from '@/components/ui/button.vue'
import Input from '@/components/ui/input.vue'
import type { ChannelProbeStatus, ChannelProbeTargetView as Target } from '@/api/channel-probe'
import { useI18n } from '@/i18n'

const props = defineProps<{ targets: Target[]; runningIds: Set<string>; candidates: ChannelProbeCandidate[]; now: number; targetId?: string; hidden?: boolean }>()
const emit = defineEmits<{ run: [target: Target]; saved: [] }>()
const { t, locale } = useI18n()
const local = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const [DefineHistory, HistoryStrip] = createReusableTemplate<{ target: Target; inDrawer?: boolean }>()
const [DefineDetails, TargetDetails] = createReusableTemplate<{ target: Target; showSettings?: boolean }>()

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
const editingScope = shallowRef<{ group: ChannelGroup; history: boolean; initial?: string }>()
const scopeDrafts = reactive(new Map<string, Route[]>())
const draftKey = (group: ChannelGroup) => JSON.stringify([group.key, !!group.targets[0]?.archived])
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
const chronological = computed(() => new Map(props.targets.map(target => [target.id, target.history.slice(0, 30).reverse()])))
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

const cards = ref<HTMLElement>()
const openModel = ref('')
const drawerRoutes = computed(() => props.targets.filter(target => !target.archived && rowKey(target) === openModel.value))
const drawerTarget = computed(() => drawerRoutes.value.length ? chosen(drawerRoutes.value) : undefined)
let returnFocus: HTMLElement | undefined

function openDetails(target: Target, event?: MouseEvent) {
  returnFocus = event?.currentTarget as HTMLElement | undefined
  openModel.value = rowKey(target)
}

function openScope(group: ChannelGroup, history: boolean, event?: MouseEvent, initial?: string) {
  returnFocus = event?.currentTarget as HTMLElement | undefined
  editingScope.value = { group, history, initial }
}

async function restoreFocus() {
  const trigger = returnFocus
  returnFocus = undefined
  await nextTick()
  const element = trigger?.isConnected ? trigger : cards.value?.querySelector<HTMLElement>('.scope-search input')
  element?.focus({ preventScroll: true })
}

function closeDetails() {
  openModel.value = ''
  void restoreFocus()
}

function closeScope() {
  if (!editingScope.value) return
  editingScope.value = undefined
  void restoreFocus()
}

let locatedTarget = ''
watch(() => [props.targetId, props.targets] as const, async ([id, targets], previous) => {
  if (id !== previous?.[0]) locatedTarget = ''
  if (!id || id === locatedTarget) return
  const target = targets.find(item => item.id === id)
  if (!target) return
  locatedTarget = id
  archived.value = !!target.archived
  search.value = ''
  const group = groups.value.find(item => item.key === target.channel_id)
  if (!group) return

  openGroups.add(group.key)
  selectModelRoute(target)
  editingScope.value = undefined
  openModel.value = ''
  if (target.kind === 'model' && !target.archived) openDetails(target)
  else openScope(group, !!target.archived, undefined, target.id)

  await nextTick()
  const triggers = cards.value?.querySelectorAll<HTMLElement>(drawerTarget.value ? '.model-summary' : '.scope-action')
  returnFocus = [...(triggers ?? [])].find(button => drawerTarget.value
    ? button.dataset.model === rowKey(target)
    : button.dataset.channel === group.key)
  returnFocus?.scrollIntoView?.({ block: 'nearest' })
}, { immediate: true })

watch(drawerTarget, (target, previous) => {
  if (!target && previous && openModel.value) closeDetails()
})
</script>

<template>
  <DefineHistory v-slot="{ target, inDrawer }">
    <div class="history" :class="{ 'drawer-history': inDrawer }">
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
  <DefineDetails v-slot="{ target, showSettings }">
    <div class="detail-grid" :class="{ 'drawer-details': !showSettings }">
      <dl class="kv">
        <dt>{{ t('ui.channelProbeCadence') }}</dt><dd>{{ target.cadence_text }}</dd>
        <dt>{{ t('ui.channelProbeNextRun') }}</dt><dd>{{ !target.enabled ? local('已暂停', 'Paused') : target.next_due_in_seconds <= 0 ? t('ui.channelProbeDueNow') : t('ui.channelProbeNextRunIn', { value: `${target.next_due_in_seconds}s` }) }}</dd>
        <dt>{{ t('ui.channelProbeLastResult') }}</dt><dd>
          {{ target.last_run_at_unix_secs == null && !target.history.length ? t('ui.channelProbeNeverRun') : result(target, target.last_status) }}<template v-if="target.last_latency_ms != null">
            · {{ target.last_latency_ms }} ms
          </template><template v-if="target.last_status_code != null">
            · HTTP {{ target.last_status_code }}
          </template>
        </dd>
        <template v-if="target.last_reason || target.last_status === 'skip'">
          <dt>{{ local('原因', 'Reason') }}</dt><dd>{{ target.last_status === 'skip' ? target.history[0]?.reason || t('ui.channelProbeSkipReasonUnknown') : target.last_reason }}</dd>
        </template>
        <template v-if="target.kind === 'model' && target.probe_message">
          <dt>{{ t('ui.channelProbeProbeMessage') }}</dt><dd>{{ target.probe_message }}</dd>
        </template>
        <dt>{{ local('端点 / 密钥 ID', 'Endpoint / key ID') }}</dt><dd>{{ target.endpoint_id }} / {{ target.key_id }}</dd>
      </dl>
      <div>
        <div class="actions">
          <Button
            type="button"
            :disabled="!target.enabled || runningIds.has(target.id)"
            @click="emit('run', target)"
          >
            {{ t(runningIds.has(target.id) ? 'ui.channelProbeRunning' : 'ui.channelProbeRunNow') }}
          </Button>
          <Button
            v-if="showSettings"
            variant="outline"
            type="button"
            @click="active.set(rowKey(target),target.id);toggle(editors,rowKey(target))"
          >
            {{ t('ui.channelProbeDialogTitle') }}
          </Button>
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
          <summary>{{ t('ui.channelProbeHistory') }} ({{ chronological.get(target.id)?.length }})</summary>
          <table>
            <thead><tr><th>{{ local('时间', 'Time') }}</th><th>{{ t('ui.channelProbeFilterStatus') }}</th><th>{{ local('原因', 'Reason') }}</th></tr></thead>
            <tbody>
              <tr
                v-for="(cell, i) in chronological.get(target.id)?.slice().reverse()"
                :key="i"
              >
                <td>{{ dates.format(cell.at_unix_secs * 1000) }}</td><td>{{ result(target, cell.status) }}</td><td class="why">{{ cell.reason || (cell.status === 'skip' ? t('ui.channelProbeSkipReasonUnknown') : '') }}</td>
              </tr>
            </tbody>
          </table>
        </details>
      </div>
    </div>
  </DefineDetails>

  <div v-show="!hidden" ref="cards" class="cards" :inert="!!drawerTarget">
    <div class="scope-search">
      <Input v-model="search" class="min-h-11 sm:max-w-64" :aria-label="t('ui.channelProbeSearchChannels')" :placeholder="t('ui.channelProbeSearchChannels')" />
      <Button :variant="archived ? 'outline' : 'secondary'" :aria-pressed="!archived" @click="archived = false">{{ local('活动和已暂停', 'Active and paused') }}</Button>
      <Button :variant="archived ? 'secondary' : 'outline'" :aria-pressed="archived" @click="archived = true">{{ local('已移出', 'Archived') }}</Button>
    </div>
    <p v-if="!groups.length" class="muted">{{ t('ui.channelProbeNoResults') }}</p>
    <section v-for="group in groups" :key="group.key" class="ch">
      <button type="button" class="ch-summary" :aria-expanded="openGroups.has(group.key)" @click="toggle(openGroups, group.key)">
        <span class="ch-name"><i class="dot" :class="[worstStatus(group.channels)]" /><span class="nm" :title="group.name">{{ group.name }}</span></span>
        <span class="ch-cadence">{{ new Set(group.targets.map(route=>route.key_id)).size }} 把密钥 · {{ new Set(group.targets.map(route=>endpointLabel(route))).size }} 种端点 · {{ group.models.length }} 个模型</span>
        <span class="avail"><b>{{ sampleRate(group.channels,now) }}</b>近24小时 · 成功/有效样本</span>
        <ChevronDown class="chevron" aria-hidden="true" />
      </button>
      <div class="scope-actions">
        <Button variant="outline" class="scope-action px-3" :data-channel="group.key" aria-haspopup="dialog" @click="openScope(group, archived, $event)">{{ archived ? local('查看归档历史', 'Archived history') : local('编辑检测范围', 'Edit probe scope') }}</Button>
        <Button v-if="!archived" variant="ghost" class="px-3" aria-haspopup="dialog" @click="openScope(group, true, $event)">{{ local('查看历史', 'View history') }}</Button>
      </div>
      <div v-if="!archived && group.channels.length" class="channel-scopes">
        <div class="route-tabs"><button v-for="target in group.channels" :key="target.id" type="button" :aria-pressed="chosen(group.channels).id===target.id" @click="active.set(rowKey(target),target.id)">{{scopeLabel(target)}} · {{ target.enabled ? status(target.last_status) : '未启用' }}</button></div>
        <HistoryStrip :target="chosen(group.channels)" />
      </div>
      <div v-if="!archived && openGroups.has(group.key)" class="ch-detail">
        <div v-if="group.channels.length" class="detail-block">
          <h3>{{ t('ui.channelProbeChannelKind') }}</h3>
          <div v-for="scope in scopeGroups([chosen(group.channels)])" :key="scope.key" class="scope-detail">
            <h4>{{ scope.name }}</h4>
            <TargetDetails v-for="target in scope.targets" :key="target.id" :target="target" :show-settings="true" />
            <ChannelProbeModelSettings v-if="editors.has(rowKey(scope.targets[0])) && chosen(group.channels).id===scope.targets[0].id" :targets="group.channels" :initial="chosen(group.channels)" :candidates="candidates" @saved="emit('saved')" />
          </div>
        </div>
        <div v-if="group.models.length" class="detail-block">
          <h3>{{ t('ui.channelProbeModelKind') }}</h3>
          <div class="models">
            <article v-for="model in group.models" :key="`${group.key}:${model.name}`" class="model">
              <div class="model-row">
                <button type="button" class="model-summary" :data-model="rowKey(model.targets[0])" aria-haspopup="dialog" @click="openDetails(chosen(model.targets), $event)">
                  <span class="ch-name"><i class="dot" :class="[worstStatus(model.targets)]" /><span class="nm" :title="model.name">{{ model.name }}</span></span>
                  <span class="avail"><b>{{ sampleRate(model.targets,now) }}</b>近24小时 · 成功/有效样本</span>
                  <ChevronRight class="chevron" aria-hidden="true" />
                </button>
                <ProbeSettingsToggle :expanded="editors.has(rowKey(chosen(model.targets)))" class="settings-button" @click="toggle(editors,rowKey(chosen(model.targets)))" />
              </div>
              <div class="model-results">
                <button v-for="target in model.targets" :key="target.id" type="button" class="tag" :aria-pressed="chosen(model.targets).id === target.id" :title="scopeLabel(target)" @click="selectModelRoute(target)">
                  {{ new Set(model.targets.map(r=>r.key_id)).size > 1 ? scopeLabel(target) : endpointLabel(target) }} · {{ target.enabled ? result(target, target.last_status) : local('未启用', 'Not enabled') }}
                </button>
              </div>
              <KeepAlive>
                <ChannelProbeModelSettings v-if="editors.has(rowKey(chosen(model.targets)))" :key="chosen(model.targets).id" :targets="model.targets" :initial="chosen(model.targets)" :candidates="candidates" @saved="emit('saved')" />
              </KeepAlive>
              <HistoryStrip :target="chosen(model.targets)" />
            </article>
          </div>
        </div>
      </div>
    </section>
  </div>
  <ProbeScopeEditor
    v-if="editingScope"
    :key="draftKey(editingScope.group)"
    :open="true"
    :draft="scopeDrafts.get(draftKey(editingScope.group))"
    :start-history="editingScope.history"
    :targets="editingScope.group.targets"
    :all-targets="targets"
    :initial="editingScope.initial"
    @preserve="scopeDrafts.set(draftKey(editingScope.group), $event)"
    @discard="scopeDrafts.delete(draftKey(editingScope.group))"
    @close="closeScope"
    @saved="emit('saved')"
  />
  <ChannelProbeModelDrawer
    v-if="drawerTarget"
    :target="drawerTarget"
    :routes="drawerRoutes"
    :route-label="scopeLabel"
    @select="selectModelRoute"
    @close="closeDetails"
  >
    <HistoryStrip :target="drawerTarget" :in-drawer="true" />
    <TargetDetails :target="drawerTarget" />
  </ChannelProbeModelDrawer>
</template>

<style scoped>
.scope-search, .scope-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.scope-search { margin-bottom: 12px; }
.scope-actions { padding: 0 16px 12px; }
.route-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.route-tabs button, .tag { max-width: 100%; border: 1px solid var(--border); border-radius: 8px; padding: 4px 8px; font-size: 12px; text-align: start; overflow-wrap: anywhere; }
.route-tabs [aria-pressed=true], .tag[aria-pressed=true] { border-color: var(--primary); }
.cards { container-type: inline-size; color: var(--foreground); }
.ch, .model { background: var(--card); border: 1px solid var(--border); overflow: hidden; }
.ch { margin-bottom: 10px; border-radius: 12px; }
.ch-summary, .model-summary { display: grid; align-items: center; width: 100%; border: 0; background: transparent; text-align: start; color: inherit; cursor: pointer; }
.ch-summary { grid-template-columns: minmax(170px,1.3fr) auto auto auto; gap: 16px; padding: 13px 16px; }
.model-row { display: flex; align-items: stretch; }
.model-summary { grid-template-columns: minmax(0,1fr) auto auto; gap: 14px; padding: 10px 13px; flex: 1; min-width: 0; }
.settings-button { flex: none; align-self: center; margin-right: 10px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground); }
.model-results { display: flex; flex-wrap: wrap; gap: 5px; padding: 0 16px 8px; }
.channel-scopes { padding: 0 16px 12px; }
.scope-detail + .scope-detail { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--border); }
.ch-summary:hover, .model-summary:hover, .route-tabs button:hover, .tag:hover { background: var(--accent); }
:is(button, summary):focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
.ch-name, .actions { display: flex; align-items: center; }
.ch-name { gap: 9px; min-width: 0; font-size: 13.5px; font-weight: 500; }
.nm { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.actions { gap: 5px; flex-wrap: wrap; }
.dot { width: 8px; height: 8px; flex: none; border-radius: 50%; }
.ok { background: #10b981; } .warn { background: #f59e0b; } .bad { background: #ef4444; }
.skip { background: repeating-linear-gradient(45deg,#f59e0b 0 3px,transparent 3px 6px); }
.unknown { background: #a9a7a0; } :global(.dark) .unknown { background: #6b6963; }
.chevron { width: 15px; height: 15px; } [aria-expanded=true] > .chevron { transform: rotate(180deg); }
.ch-cadence, .avail, .muted, .strip-cap, .kv dt { color: var(--muted-foreground); font-size: 11.5px; }
.avail { text-align: end; } .avail b { display: block; color: var(--foreground); font-size: 15px; font-variant-numeric: tabular-nums; }
.history { padding: 0 16px 12px; } .strip-cap { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 5px; margin-bottom: 5px; }
.strip { display: grid; grid-template-columns: repeat(30, minmax(0, 1fr)); gap: 2px; }
.strip-cell { height: 18px; border-radius: 2px; }
.strip-cell:hover { outline: 2px solid var(--card); outline-offset: -2px; }
.ch-detail { padding: 15px 16px 17px; border-top: 1px solid var(--border); background: var(--background); }
.detail-block + .detail-block { margin-top: 16px; padding-top: 15px; border-top: 1px solid var(--border); }
h3 { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
.detail-grid { display: grid; gap: 18px; grid-template-columns: minmax(0,1fr) minmax(0,1.25fr); font-size: 12.5px; }
.kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 7px 16px; align-content: start; }
.kv dd { text-align: end; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.backoff, .recent { margin-top: 12px; } .backoff { border-inline-start: 3px solid #f59e0b; padding-inline-start: 8px; }
.recent summary { cursor: pointer; } table { width: 100%; table-layout: fixed; overflow-wrap: anywhere; } th, td { padding: 4px; text-align: start; border-bottom: 1px solid var(--border); }
.why { color: var(--muted-foreground); }
.models { display: flex; flex-direction: column; gap: 8px; } .model { border-radius: 8px; }
.drawer-history { padding: 0; }
.drawer-details { grid-template-columns: minmax(0, 1fr); }
@container (max-width: 680px) {
  .ch-summary { grid-template-columns: minmax(0,1fr) auto auto; gap: 7px; }
  .ch-name { grid-area: 1 / 1; } .avail { grid-area: 1 / 2; } .chevron { grid-area: 1 / 3; }
  .ch-cadence { grid-column: 1 / -1; justify-self: start; }
  .model-summary { grid-template-columns: minmax(0,1fr) auto; gap: 7px; }
  .model-summary .chevron { grid-area: 1 / 2; }
  .model-summary .avail { grid-area: 2 / 1 / 3 / -1; text-align: start; }
  .model-summary .avail b { display: inline; margin-inline-end: 5px; }
  .settings-button { margin-right: 6px; }
  .detail-grid { grid-template-columns: minmax(0,1fr); }
}
@media (max-width: 639px) {
  .scope-search input { font-size: 16px; }
  :is(.ch-summary, .model-summary, .tag, .route-tabs button, .settings-button) { min-width: 44px; min-height: 44px; }
  .strip { grid-template-columns: repeat(15, minmax(0, 1fr)); }
  .recent summary { min-height: 44px; line-height: 44px; }
}
</style>
