<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import Dialog from '@/components/ui/dialog/Dialog.vue'
import {
  fetchChannelProbeCandidates,
  fetchChannelProbeRuns,
  patchChannelProbeTarget,
  type ChannelProbeRun,
  type ChannelProbeCandidate,
  type ChannelProbeTargetView as Target,
} from '@/api/channel-probe'
import { alias, changed, endpoint, hasChanges, loadRoute, newRoute, scopeKey, scopeOf, type Route } from './probeRoutes'
import ProbeRouteEditor from './ProbeRouteEditor.vue'
import ProbeRouteSave from './ProbeRouteSave.vue'
const props = defineProps<{
  targets: Target[]
  allTargets: Target[]
  draft?: Route[]
  initial?: string
  startHistory?: boolean
  open: boolean
}>()
const emit = defineEmits<{ saved: []; close: []; preserve: [Route[]]; discard: []; 'update:open': [value: boolean] }>()
const saveArea = ref<{ review: () => Promise<void>; execute: () => Promise<void>; cancel: () => void }>()
const routes = ref<Route[]>(props.draft ? [...props.draft] : []),
  options = ref<ChannelProbeCandidate[]>([]),
  selected = ref(''),
  addition = ref('')
const error = ref(''),
  loading = ref(false),
  locked = ref(false),
  confirming = ref(false),
  history = ref<ChannelProbeRun[] | null>(null)
const loadedOnce = ref(false)
const leaveWarning = ref(false)
const warningBox = ref<HTMLElement>()
const saveMode = ref<'edit' | 'review' | 'result'>(props.draft?.some(route => route.message.startsWith('保存失败')) ? 'result' : 'edit')
const failedRoutes = computed(() => routes.value.filter(route => route.message.startsWith('保存失败')))
const identity = (route: Route) => JSON.stringify([scopeKey(route.scope), route.model])
const retryIds = ref<string[]>([])
const retryRoutes = computed(() => routes.value.filter(route => retryIds.value.includes(identity(route))))
const active = computed(() => routes.value.find((route) => identity(route) === selected.value))
const incomplete = computed(
  () => loading.value || !!error.value || routes.value.some((route) => !route.loaded),
)
const pending = computed(() => routes.value.filter(hasChanges))

const unsaved = computed(() => pending.value)
const choices = computed(() =>
  options.value
    .flatMap((scope) =>
      [null, ...scope.models].map((model) => ({
        scope,
        model,
        id: JSON.stringify([scopeKey(scope), model]),
      })),
    )
    .filter((choice) => !routes.value.some((route) => identity(route) === choice.id)),
)
const title = (route: Route) =>
  [alias(route.scope), endpoint(route.scope), route.model || '渠道连通'].join(' / ')
async function read() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    if (!options.value.length) {
      options.value = (await fetchChannelProbeCandidates()).filter(
        (scope) => scope.channel_id === props.targets[0].channel_id,
      )
    }
    if (!routes.value.length) {
      routes.value = props.targets.map((target) =>
        newRoute(scopeOf(target, options.value), target.model_name, props.targets, false),
      )
      selected.value = identity(
        routes.value.find((route) => route.target?.id === props.initial) ?? routes.value[0],
      )
      if (props.startHistory) await showHistory()
    }
    await Promise.allSettled(routes.value.map(loadRoute))
    if (!selected.value && routes.value.length)
      selected.value = identity(routes.value.find(route => route.message.startsWith('保存失败')) ?? routes.value[0])
  } catch {
    error.value = '无法读取渠道范围'
  } finally {
    loading.value = false
  }
}
watch(leaveWarning, async visible => { if (visible) { await nextTick(); warningBox.value?.scrollIntoView?.({block:'nearest'}) } })
watch(() => props.open, async isOpen => {
  if (!isOpen) return
  leaveWarning.value = false
  confirming.value = false
  if (!loadedOnce.value) { loadedOnce.value = true; await read() }
}, { immediate: true })
async function choose(id: string) {
  selected.value = id
  history.value = null
  confirming.value = false
  leaveWarning.value = false
}
async function add() {
  const option = choices.value.find((choice) => choice.id === addition.value)
  if (!option) return
  routes.value.push(newRoute(option.scope, option.model, props.allTargets, true))
  choose(option.id)
  addition.value = ''
  await read()
}
async function showHistory() {
  const id = active.value?.target?.id
  try {
    const rows = id ? await fetchChannelProbeRuns({ target_id: id, limit: 30 }) : []
    if (active.value?.target?.id === id) history.value = rows
  } catch {
    error.value = '历史读取失败，请重试'
  }
}
async function archive() {
  const route = active.value
  if (!route?.target || incomplete.value || locked.value) return
  locked.value = true
  try {
    const target = await patchChannelProbeTarget(route.target.id, { archived: true, enabled: false })
    route.target = target
    route.base.enabled = false
    route.values = { ...route.base }
    route.enroll = false
    confirming.value = false
    leaveWarning.value = false
    emit('saved')
  } catch {
    error.value = '移出失败，请重试'
  } finally {
    locked.value = false
  }
}
function frequencyUnit(value: string) {
  return ({ hour: '小时', min: '分钟', day: '天', week: '周' } as Record<string, string>)[value] ?? value
}
async function review() {
  retryIds.value = saveMode.value === 'result' && failedRoutes.value.length
    ? failedRoutes.value.map(identity)
    : []
  await saveArea.value?.review()
}
async function execute() {
  await saveArea.value?.execute()
}
function saved() {
  leaveWarning.value = false
  if (!failedRoutes.value.length) retryIds.value = []
  if (!pending.value.length) emit('discard')
  emit('saved')
}
function requestClose() {
  if (locked.value) return
  if (saveMode.value === 'review') saveArea.value?.cancel()
  if (unsaved.value.length) leaveWarning.value = true
  else close()
}
function discard() {
  leaveWarning.value = false
  close()
}
function preserveFailedDraft() {
  leaveWarning.value = false
  close(true)
}
function close(preserve = false) {
  loadedOnce.value = false
  if (preserve) emit('preserve', [...routes.value])
  else {
    routes.value = []
    saveMode.value = 'edit'
    leaveWarning.value = false
    emit('discard')
  }
  emit('update:open', false)
  emit('close')
}

</script>

<template>
  <Dialog
    :model-value="open"
    @update:model-value="requestClose"
    size="4xl"
    title="编辑检测范围"
    :description="targets[0].channel_name + ' · 已添加渠道'"
    :persistent="locked"
    :close-on-backdrop="!locked"
    :disable-escape-on-input="true"
    panel-class="scope-dialog"
    @update:open="requestClose"
  >
    <template #header-actions>
      <span class="scope-context">{{ active ? title(active) : targets[0].channel_name }}</span>
    </template>
    <section class="scope-panel" aria-label="渠道检测范围">
      <div class="scope-summary">
        <span>{{ routes.length }} 条路线</span>
        <span>{{ routes.filter(route => route.base.enabled && !route.target?.archived).length }} 条检测中</span>
        <span>{{ routes.filter(route => !route.base.enabled && !route.target?.archived).length }} 条已暂停</span>
      </div>
      <label>选择要编辑的路线<select :value="selected" :disabled="locked" @change="choose(($event.target as HTMLSelectElement).value)"><option v-for="route in routes" :key="identity(route)" :value="identity(route)">{{ title(route) }} · {{ route.target?.archived ? '已移出' : !route.target ? '新增' : route.base.enabled ? '检测中' : '已暂停' }}</option></select></label>
      <div v-if="!targets[0].archived && choices.length" class="controls"><label>新增路线<select v-model="addition" :disabled="locked"><option value="">选择密钥 / 端点 / 模型</option><option v-for="choice in choices" :key="choice.id" :value="choice.id">{{ alias(choice.scope) }} / {{ endpoint(choice.scope) }} / {{ choice.model || '渠道连通' }}</option></select></label><button :disabled="locked || !addition" @click="add">加入草稿</button></div>
      <p v-if="loading" role="status">正在读取原配置…</p>
      <div v-if="incomplete && !loading" role="alert"><p>{{ error || '以下配置未加载，本次保存已禁用，重试保留草稿。' }}</p><p v-for="route in routes.filter(r=>!r.loaded)" :key="identity(route)">{{ title(route) }} · {{ !('quiz' in route.configs) ? '题库未加载 ' : '' }}{{ !('pelican' in route.configs) ? '鹈鹕未加载' : '' }}</p><button @click="read">重试读取</button></div>
      <template v-if="active">
        <div v-if="active.model && active.target" class="read-status"><span>题库 · {{ 'quiz' in active.configs ? active.configs.quiz ? '已读取 · '+(active.configs.quiz.ids ? '自定义题单' : active.base.tier)+' · 阈值 '+active.configs.quiz.threshold : '已关闭' : '未加载' }}</span><span>鹈鹕 · {{ 'pelican' in active.configs ? active.configs.pelican ? '已读取' : '已关闭' : '未加载' }}</span></div>
        <p v-if="active.held.quiz || active.held.pelican" class="notice">{{ [active.held.quiz && '题库', active.held.pelican && '鹈鹕'].filter(Boolean).join('、') }}原计划已保留，需重新确认排程后才会派发。</p>
        <div class="controls"><button @click="showHistory">查看路线历史</button><template v-if="active.target && !active.target.archived"><button :disabled="locked || incomplete" @click="active.values.enabled = !active.values.enabled">{{ active.values.enabled ? '暂停路线' : '恢复路线' }}</button><button :disabled="locked || incomplete" @click="confirming = true">移出检测范围</button></template></div>
        <div v-if="confirming" class="notice danger"><b>确认移出 {{ title(active) }}？</b><p>停止调度并保留原目标与历史。本路尚未保存的草稿将舍弃。</p><button :disabled="locked" @click="archive">确认移出并保留历史</button><button @click="confirming = false">取消</button></div>
        <div v-if="history" class="notice"><b>路线历史</b><p v-if="!history.length">未运行</p><p v-for="run in history" :key="run.id">{{ new Date(run.created_at_unix_secs*1000).toLocaleString() }} · {{ run.kind }} · {{ run.status }} {{ run.reason }}</p></div>
        <label v-if="!active.loaded && !active.target?.archived">连通检测间隔<input v-model.number="active.values.interval_n" type="number" min="1"></label>
        <fieldset v-if="active.loaded && !active.target?.archived" :disabled="locked"><ProbeRouteEditor :key="identity(active)" :routes="routes.filter(route => route.loaded && !route.target?.archived && route.model === active?.model)" :initial="scopeKey(active.scope)" /></fieldset>
      </template>
      <div v-if="pending.length" class="notice"><b>本次更改</b><p v-for="route in pending" :key="identity(route)">{{ title(route) }} · {{ route.enroll ? '新增' : route.activate ? '恢复' : route.base.enabled && !route.values.enabled ? '暂停' : '调整' }} · 间隔 {{ route.base.interval_n }} → {{ route.values.interval_n }} {{ frequencyUnit(route.values.freq) }}<template v-if="changed(route,'quiz')"> · 修改题库</template><template v-if="changed(route,'pelican')"> · 修改鹈鹕</template></p></div>
      <div v-if="leaveWarning" ref="warningBox" class="notice warning" role="alert"><b>{{ saveMode === 'result' && failedRoutes.length ? '还有路线未保存成功' : '有未保存的更改' }}</b><p>{{ saveMode === 'result' && failedRoutes.length ? '请重试失败路线，或放弃尚未保存的更改。' : '关闭将舍弃当前草稿和未确认的费用。' }}</p><button @click="discard">放弃更改并关闭</button><button v-if="saveMode === 'result' && failedRoutes.length" @click="preserveFailedDraft">关闭并保留</button><button @click="leaveWarning = false">继续编辑</button></div>
      <ProbeRouteSave ref="saveArea" footer-controlled :routes="retryIds.length ? retryRoutes : pending" :initial-mode="saveMode" :review-all="true" :blocked="incomplete || confirming" @mode="saveMode = $event" @lock="locked = $event" @saved="saved" />
      <button v-if="!pending.length" disabled>保存</button>
    </section>
    <template #footer>
      <button class="secondary" :disabled="locked" @click="requestClose">取消 / 关闭</button>
      <button v-if="leaveWarning" class="danger" :disabled="locked" @click="discard">放弃更改</button>
      <button v-else class="primary" :disabled="incomplete || locked || confirming || !unsaved.length" @click="saveMode === 'review' ? execute() : review()">{{ saveMode === 'review' ? '确认费用并保存' : saveMode === 'result' && failedRoutes.length ? '重试失败路线' : !unsaved.length && pending.length ? '已保存' : '保存更改' }}</button>
    </template>

  </Dialog>
</template>

<style scoped>
.scope-dialog { --scope-mobile-gutter: 0px; }
.scope-dialog :deep(.scope-context) { display:block;max-width:42vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.78rem;color:var(--muted-foreground); }
.scope-dialog :deep([role='dialog']) { width:min(960px, calc(100vw - 2rem)); }
@media(max-width:640px) { .scope-dialog :deep([role='dialog']) { width:100%;max-height:100dvh;height:100dvh;border-radius:0; } .scope-dialog :deep([role='dialog']>div:last-child) { flex:1;min-height:0; } }
.scope-dialog :deep([role='dialog']>div:nth-child(2)) { flex:1;min-height:0;display:flex;flex-direction:column; }
.scope-dialog :deep([role='dialog']>div:nth-child(2)) { min-width:0; }
.scope-dialog :deep([role='dialog']>div:last-child) { flex-wrap:wrap;justify-content:flex-end; }
.scope-dialog :deep([role='dialog']>div:last-child > button) { flex:0 0 auto;width:auto!important; }
@media(max-width:640px) { .scope-dialog :deep([role='dialog']>div:last-child > button) { flex:1 1 100%;width:100%!important; } }
.scope-dialog :deep([role='dialog']>div:nth-child(2)>section) { flex:1;min-height:0;overflow-y:auto; }

.scope-summary{display:flex;flex-wrap:wrap;gap:.5rem}.scope-summary span{padding:.25rem .55rem;border-radius:999px;background:var(--muted);font-size:.8rem;color:var(--muted-foreground)}
.scope-panel {
  display: grid;
  gap: 0.65rem;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--background);
  min-width: 0;
}
.scope-panel select {width:100%;min-width:0}
.scope-panel header,
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.scope-panel header {
  justify-content: space-between;
}
.scope-panel h3,
.scope-panel b {
  font-weight: 650;
}
.scope-panel label {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.25rem;
  min-width: 0;
}
.scope-panel input:not([type='checkbox']){width:100%;min-width:0;padding:.45rem .65rem;border:1px solid var(--border);border-radius:.4rem;background:var(--background)}
.scope-panel select,
.scope-panel button {
  max-width: 100%;
  padding: 0.35rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 0.4rem;
  background: var(--background);
}
.scope-panel button,.scope-dialog :deep([role='dialog']>div:last-child > button){min-height:2.5rem;cursor:pointer}
.scope-dialog :deep([role='dialog']>div:last-child > .primary){background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}
.scope-dialog :deep([role='dialog']>div:last-child > .danger){border-color:var(--destructive);color:var(--destructive)}
.scope-dialog :deep([role='dialog']>div:last-child > .secondary){background:var(--background)}
.scope-panel button:disabled {
  opacity: 0.5;
}
.warning{border-left:3px solid var(--warning, #d97706)}.danger{border-left:3px solid var(--destructive)}
.notice,
[role='alert'] {
  padding: 0.65rem;
  background: var(--muted);
  border-radius: 0.5rem;
}
.scope-panel fieldset {
  min-width: 0;
}
.read-status {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.read-status span {
  background: var(--muted);
  border-radius: 0.4rem;
  padding: 0.2rem 0.5rem;
  font-size: 0.8rem;
}
</style>
