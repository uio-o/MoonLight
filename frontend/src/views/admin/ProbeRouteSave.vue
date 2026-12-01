<script setup lang="ts">
import { computed, ref } from 'vue'
import { alias, endpoint, prepare, requests, saveRoute, connectionRequests, type Route } from './probeRoutes'
const props = defineProps<{ routes: Route[] }>()
const emit = defineEmits<{ lock: [value: boolean]; saved: [] }>()
const mode = ref<'edit' | 'review' | 'result'>('edit'),
  busy = ref(false),
  error = ref('')
const pending = computed(() => props.routes.filter((route) => !route.done))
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
async function review() {
  if (busy.value) return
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
    if (totals.value.connect + totals.value.quiz + totals.value.pelican) mode.value = 'review'
    else await execute()
  } catch (reason) {
    error.value = String(reason)
    emit('lock', mode.value === 'result')
  } finally {
    busy.value = false
  }
}
async function execute() {
  busy.value = true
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
  emit('saved')
}
function cancel() {
  mode.value = 'edit'
  emit(
    'lock',
    props.routes.some((route) => route.completed.size > 0 || route.done),
  )
}
</script>

<template>
  <section class="save-area" aria-live="polite">
    <p v-if="error">{{ error }}</p>
    <template v-if="mode === 'review'"
      ><b>确认上游请求与费用</b>
      <p>连通 {{ totals.connect }} 次/轮 · 题库 {{ totals.quiz }} 次/轮 · 鹈鹕 {{ totals.pelican }} 次/轮</p>
      <p>各路按各自频率执行。{{ price }}</p>
      <button type="button" :disabled="busy" @click="execute">确认并保存</button>
      <button type="button" :disabled="busy" @click="cancel">取消</button></template
    >
    <template v-else
      ><button v-if="pending.length" type="button" :disabled="busy" @click="review">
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
.save-area button:first-of-type {
  background: var(--primary);
  color: var(--primary-foreground);
}
</style>
