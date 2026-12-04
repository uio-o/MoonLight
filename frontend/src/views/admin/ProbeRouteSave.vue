<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { alias, endpoint, prepare, requests, saveRoute, connectionRequests, hasChanges, type Route } from './probeRoutes'
const props = defineProps<{ routes: Route[]; blocked?: boolean; reviewAll?: boolean; footerControlled?: boolean; initialMode?: 'edit' | 'review' | 'result' }>()
const emit = defineEmits<{ lock: [value: boolean]; saved: []; mode: ['edit' | 'review' | 'result'] }>()
const mode = ref<'edit' | 'review' | 'result'>(props.initialMode ?? 'edit'),
  busy = ref(false),
  error = ref('')
const pending = computed(() => props.routes.filter(hasChanges))
const totals = computed(() =>
  pending.value.reduce(
    (sum, route) => ({
      connect: sum.connect + connectionRequests(route),
      quiz: sum.quiz + requests(route, 'quiz'),
      pelican: sum.pelican + requests(route, 'pelican'),
    }),
    { connect: 0, quiz: 0, pelican: 0 },
  ),
)
const price = computed(() => {
  let quoted = 0,
    tokenBilling = false,
    unknown = false
  for (const route of pending.value) {
    let unquoted = connectionRequests(route)
    for (const kind of ['quiz', 'pelican'] as const) {
      const count = requests(route, kind)
      if (!count) continue
      const fee = route.quotes[kind]?.unit_usd
      if (fee != null) quoted += fee
      else unquoted += count
    }
    if (!unquoted) continue
    const model = route.price,
      fixed = model?.effective_price_per_request ?? model?.price_per_request
    if (fixed != null) quoted += fixed * unquoted
    if (model?.effective_input_price != null && model.effective_output_price != null) {
      tokenBilling ||= model.effective_input_price > 0 || model.effective_output_price > 0
    } else if (fixed == null || model?.effective_tiered_pricing) unknown = true
  }
  if (unknown) return '暂无法估算费用'
  return tokenBilling
    ? `已知按次费用 $${  quoted.toFixed(6)  }，另按实际 token 计费`
    : `预计每轮 $${  quoted.toFixed(6)}`
})
function dailyCost(route: Route) {
  if (!route.model) return '渠道列表检查按上游规则计费'
  const unit = route.price?.effective_price_per_request ?? route.price?.price_per_request
  if (unit == null) return '连通费用按实际用量结算，当前无法估算'
  const delta = (Number(daily(route.values)) - Number(daily(route.base))) * unit
  return `连通按次费用变化 ${delta < 0 ? '−' : '+'}$${Math.abs(delta).toFixed(6)}/日，token 另计`
}
function daily(plan: Route['values']) {
  if (!plan.enabled) return '0'
  const rate = plan.freq === 'week' ? new Set(plan.week_days.split(',').filter(Boolean)).size / 7
    : plan.freq === 'day' ? 1 : (plan.freq === 'min' ? 1440 : 24) / plan.interval_n
  return Number(rate.toFixed(2)).toString()
}
async function review() {
  if (busy.value || props.blocked) return
  error.value = ''
  busy.value = true
  emit('lock', true)
  try {
    const prices = new Map()
    for (const route of pending.value) {
      if (!Number.isInteger(route.values.interval_n) || route.values.interval_n < 1)
        throw Error('连通检测间隔须为正整数')
      await prepare(route, prices)
    }
    if ((props.reviewAll && pending.value.some(route => route.activate || route.enroll || route.base.enabled !== route.values.enabled)) || totals.value.connect + totals.value.quiz + totals.value.pelican) mode.value = 'review'
    else await execute()
  } catch (reason) {
    error.value = String(reason)
    emit('lock', !props.footerControlled && mode.value === 'result')
  } finally {
    busy.value = false
    if (props.footerControlled) emit('lock', false)
  }
}
async function execute() {
  busy.value = true
  emit('lock', true)
  mode.value = 'result'
  for (const route of [...pending.value]) {
    route.message = '保存中'
    try {
      await saveRoute(route)
    } catch (reason) {
      route.message = `保存失败：${  reason instanceof Error ? reason.message : String(reason)}`
    }
  }
  busy.value = false
  emit('lock', false)
  emit('saved')
}
function cancel() {
  if (busy.value) return
  mode.value = 'edit'
  emit('mode', 'edit')
  emit(
    'lock',
    false,
  )
}
watch(mode, value => emit('mode', value), { immediate: true })
defineExpose({ review, execute, cancel })
</script>

<template>
  <section class="save-area" aria-live="polite">
    <p v-if="error">{{ error }}</p>
    <section v-if="mode === 'review'" class="review-card"><b>确认上游请求与费用</b>
      <p>连通 {{ totals.connect }} 次/轮 · 题库 {{ totals.quiz }} 次/轮 · 鹈鹕 {{ totals.pelican }} 次/轮</p>
      <p v-for="route in pending" :key="JSON.stringify([route.scope.key_id,route.scope.endpoint_id,route.model])">{{ alias(route.scope) }} / {{ endpoint(route.scope) }} / {{ route.model || '渠道连通' }} · 连通检查 {{ daily(route.base) }} → {{ daily(route.values) }} 次/日 · {{ dailyCost(route) }}</p>
      <p>各路按各自频率执行。{{ price }}</p>
      <button v-if="!footerControlled" type="button" :disabled="busy" @click="execute">确认并保存</button>
      <button v-if="!footerControlled" type="button" :disabled="busy" @click="cancel">取消</button>
      <button v-if="footerControlled" type="button" :disabled="busy" @click="cancel">返回编辑</button>
    </section>
    <template v-else
      ><button v-if="pending.length && !footerControlled" type="button" :disabled="busy || blocked" @click="review">
        {{ busy ? '处理中…' : mode === 'result' ? '重试失败路线' : '保存' }}
      </button></template
    >
    <ul v-if="mode === 'result'">
      <li
        v-for="route in routes"
        :key="
          JSON.stringify([route.scope.channel_id, route.scope.key_id, route.scope.endpoint_id, route.model])
        "
      >
        {{ alias(route.scope) }} / {{ endpoint(route.scope) }} / {{ route.model || '渠道连通' }} ·
        {{ route.message }}
      </li>
    </ul>
  </section>
</template>

<style scoped>
.review-card{padding:.8rem;border:1px solid var(--border);border-radius:.6rem;background:var(--muted)}
.save-area {
  margin-top: 12px;
  font-size: 13px;
}
.save-area p,
.save-area ul {
  margin: 6px 0;
}
.save-area button {
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
}
.save-area button:disabled {opacity:.45;cursor:not-allowed}
.save-area button:first-of-type {
  background: var(--primary);
  color: var(--primary-foreground);
}
</style>
