<script setup lang="ts">
import { computed, ref } from 'vue'
import apiClient from '@/api/client'
import { deepConfigForRequest } from './deepProbeConfig'

interface Config { source: string; freq: string; at_time: string; week_days: string; paused?: boolean }
interface State { requires_confirmation?: boolean; config: Config | null; enabled: boolean; model: string; channel: string; endpoint: string; key: string }
interface Quote { target: State; config: Config; frequency: string; monthly_runs: number; unit_usd: number | null; monthly_usd: number | null; input_token_budget: number; output_token_budget: number }
const props = defineProps<{ targetId: string; enabled: boolean }>()
const url = computed(() => `/api/admin/channel-probe/targets/${encodeURIComponent(props.targetId)}/pelican`)
const state = ref<State>()
const draft = ref<Config>({ source: 'independent', freq: 'week', at_time: '18:00', week_days: '1' })
const quote = ref<Quote>()
const intent = ref<'run' | 'save'>('save')
const error = ref('')
const notice = ref('')
const busy = ref(false)
async function perform(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (reason) {
    const failure = reason as { response?: { data?: { detail?: string } }; message?: string }
    error.value = failure.response?.data?.detail || failure.message || '操作未成功'
  } finally { busy.value = false }
}
async function load() {
  const result = (await apiClient.get<State>(url.value)).data
  state.value = result
  if (result.config) draft.value = { ...result.config }
}
function review(action: 'run' | 'save') {
  return perform(async () => {
    intent.value = action
    const config = deepConfigForRequest('pelican', action === 'run' ? state.value?.config : draft.value)
    quote.value = (await apiClient.post<Quote>(`${url.value}/quote`, { config })).data
  })
}
function confirm() {
  return perform(async () => {
    if (!quote.value) return
    const payload = { config: deepConfigForRequest('pelican', quote.value.config), quote: { ...quote.value, config: deepConfigForRequest('pelican', quote.value.config) } }
    quote.value = undefined
    if (intent.value === 'run') await apiClient.post(`${url.value}/run`, payload)
    else await apiClient.put(url.value, payload)
    await load()
    notice.value = intent.value === 'run' ? '本次结果已写入作品历史。' : '排程已保存。'
  })
}
function disable() {
  return perform(async () => { await apiClient.put(url.value, { disable: true }); await load() })
}
function cost(value: number | null) {
  return value == null ? '暂无法估算' : new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 }).format(value)
}
</script>

<template>
  <section>
    <button v-if="!state" type="button" :disabled="busy || !enabled" @click="perform(load)">鹈鹕检验设置</button>
    <fieldset v-else :disabled="busy || !enabled" class="pelican-settings">
      <legend>鹈鹕检验</legend>
      <p v-if="state.config?.paused || state.requires_confirmation">上游排程已变化，深检已暂停。请核对费用后确认恢复。</p>
      <p v-else-if="!quote">{{ state.config ? '深检排程已启用' : '深检排程已关闭' }}</p>
      <template v-if="quote">
        <p>{{ quote.target.channel }} / {{ quote.target.endpoint }} / {{ quote.target.key }} / {{ quote.target.model }}</p>
        <p>{{ quote.frequency }}，预计每月 {{ quote.monthly_runs.toFixed(2) }} 次</p>
        <p>单次 {{ cost(quote.unit_usd) }}，每月 {{ cost(quote.monthly_usd) }}</p>
        <p>估算按输入 {{ quote.input_token_budget }} token 预算、输出上限 {{ quote.output_token_budget }} token 计算。</p>
        <button type="button" @click="confirm">{{ intent === 'run' ? '确认生成一次' : '确认启用排程' }}</button>
        <button type="button" @click="quote = undefined">取消</button>
      </template>
      <template v-else>
        <label>排程来源 <select v-model="draft.source"><option value="independent">独立排程</option><option value="channel">跟随渠道</option><option value="model">跟随模型</option></select></label>
        <template v-if="draft.source === 'independent'">
          <label>频率 <select v-model="draft.freq"><option value="week">每周</option><option value="day">每日</option></select></label>
          <label v-if="draft.freq === 'week'">星期 <select v-model="draft.week_days"><option v-for="day in 7" :key="day" :value="String(day)">{{ ['一','二','三','四','五','六','日'][day-1] }}</option></select></label>
          <label>时间 <input v-model="draft.at_time" type="time"></label>
        </template>
        <button type="button" @click="review('save')">核对排程与费用</button>
        <button v-if="state.config && !state.config.paused && !state.requires_confirmation" type="button" @click="review('run')">手动深检</button>
        <button v-if="state.config" type="button" @click="disable">关闭深检</button>
      </template>
    </fieldset>
    <p v-if="error" role="status">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped>
.pelican-settings { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; padding: .75rem 0; }
.pelican-settings p { flex-basis: 100%; }
.pelican-settings label { display: inline-flex; align-items: center; gap: .35rem; }
button, select, input { border: 1px solid var(--border); border-radius: .35rem; padding: .25rem .5rem; }
button:disabled { opacity: .55; }
</style>
