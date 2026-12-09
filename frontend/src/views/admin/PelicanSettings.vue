<script setup lang="ts">
import { nextTick, ref } from 'vue'
import apiClient from '@/api/client'
import Button from '@/components/ui/button.vue'
import { useI18n } from '@/i18n'
import { deepConfigForRequest } from './deepProbeConfig'
import DeepProbeQuote from './DeepProbeQuote.vue'

interface Config { source: string; freq: string; at_time: string; week_days: string; paused?: boolean }
interface State { requires_confirmation?: boolean; config: Config | null; enabled: boolean; model: string; channel: string; endpoint: string; key: string }
interface Quote { target: State; config: Config; frequency: string; monthly_runs: number; unit_usd: number | null; monthly_usd: number | null; input_token_budget: number; output_token_budget: number }
const props = defineProps<{ targetId: string; enabled: boolean }>()
const emit = defineEmits<{ ran: [targetId: string] }>()
const { t, locale } = useI18n()
const targetId = props.targetId
const url = `/api/admin/channel-probe/targets/${encodeURIComponent(targetId)}/pelican`
const state = ref<State>()
const draft = ref<Config>({ source: 'independent', freq: 'week', at_time: '18:00', week_days: '1' })
const quote = ref<Quote>()
const intent = ref<'run' | 'save'>('save')
const error = ref('')
const notice = ref('')
const busy = ref(false)
const section = ref<HTMLElement>()
async function perform(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (reason) {
    const failure = reason as { response?: { data?: { detail?: string } }; message?: string }
    error.value = failure.response?.data?.detail || failure.message || t('deepProbe.operationFailed')
  } finally { busy.value = false }
}
async function load() {
  const result = (await apiClient.get<State>(url)).data
  state.value = result
  if (result.config) draft.value = { ...result.config }
}
async function openSettings() {
  await perform(load)
  if (state.value) await focusControl('select')
}
function review(action: 'run' | 'save') {
  return perform(async () => {
    intent.value = action
    const config = deepConfigForRequest('pelican', action === 'run' ? state.value?.config : draft.value)
    quote.value = (await apiClient.post<Quote>(`${url}/quote`, { config })).data
  })
}
async function confirm() {
  await perform(async () => {
    if (!quote.value) return
    const config = deepConfigForRequest('pelican', quote.value.config)
    const payload = { config, quote: { ...quote.value, config } }
    quote.value = undefined
    if (intent.value === 'run') {
      await apiClient.post(`${url}/run`, payload)
      emit('ran', targetId)
    } else await apiClient.put(url, payload)
    await load()
    notice.value = t(intent.value === 'run' ? 'deepProbe.pelicanRunSaved' : 'deepProbe.scheduleSaved')
  })
  await focusControl(`[data-review="${intent.value}"]`)
}
function disable() {
  return perform(async () => { await apiClient.put(url, { disable: true }); await load() })
}
async function focusControl(selector: string) {
  await nextTick()
  const control = section.value?.querySelector<HTMLElement>(selector) ?? section.value?.querySelector<HTMLElement>('[data-review="save"]')
  control?.focus()
}
function cancelQuote() {
  quote.value = undefined
  void focusControl(`[data-review="${intent.value}"]`)
}
function weekday(day: number) {
  return new Intl.DateTimeFormat(locale.value, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2024, 0, day))
}
</script>

<template>
  <div ref="section" class="pelican-settings space-y-3" :aria-busy="busy">
    <Button v-if="!state" variant="outline" class="px-3" :disabled="busy || !enabled" @click="openSettings">{{ t('deepProbe.pelicanSettings') }}</Button>
    <fieldset v-else :disabled="busy || !enabled" class="min-w-0 space-y-3">
      <legend class="sr-only">{{ t('deepProbe.pelicanSettings') }}</legend>
      <p v-if="state.config?.paused || state.requires_confirmation" class="deep-probe-notice">{{ t('deepProbe.pelicanPaused') }}</p>
      <p v-else-if="!quote" class="text-muted-foreground">{{ t(state.config ? 'deepProbe.pelicanOn' : 'deepProbe.pelicanOff') }}</p>
      <DeepProbeQuote
        v-if="quote"
        :target="quote.target"
        :frequency="quote.frequency"
        :requests="1"
        :monthly-requests="quote.monthly_runs"
        :monthly-precision="2"
        :unit-cost="quote.unit_usd"
        :monthly-cost="quote.monthly_usd"
        :input-budget="quote.input_token_budget"
        :output-budget="quote.output_token_budget"
        :confirm-label="t(intent === 'run' ? 'deepProbe.pelicanConfirmRun' : 'deepProbe.confirmSchedule')"
        @confirm="confirm"
        @cancel="cancelQuote"
      />
      <template v-else>
        <div class="deep-probe-fields">
          <label>{{ t('deepProbe.scheduleSource') }}
            <select v-model="draft.source"><option value="independent">{{ t('deepProbe.independent') }}</option><option value="channel">{{ t('deepProbe.followChannel') }}</option><option value="model">{{ t('deepProbe.followModel') }}</option></select>
          </label>
          <template v-if="draft.source === 'independent'">
            <label>{{ t('deepProbe.frequency') }} <select v-model="draft.freq"><option value="week">{{ t('deepProbe.weekly') }}</option><option value="day">{{ t('deepProbe.daily') }}</option></select></label>
            <label v-if="draft.freq === 'week'">{{ t('deepProbe.weekday') }} <select v-model="draft.week_days"><option v-for="day in 7" :key="day" :value="String(day)">{{ weekday(day) }}</option></select></label>
            <label>{{ t('deepProbe.time') }} <input v-model="draft.at_time" type="time"></label>
          </template>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button data-review="save" class="h-auto min-h-11 px-3 py-2" @click="review('save')">{{ t('deepProbe.pelicanReview') }}</Button>
          <Button v-if="state.config && !state.config.paused && !state.requires_confirmation" data-review="run" variant="outline" class="px-3" @click="review('run')">{{ t('deepProbe.pelicanRun') }}</Button>
          <Button v-if="state.config" variant="ghost" class="px-3" @click="disable">{{ t('deepProbe.pelicanDisable') }}</Button>
        </div>
      </template>
    </fieldset>
    <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
    <p v-if="notice" role="status" class="text-muted-foreground">{{ notice }}</p>
  </div>
</template>
