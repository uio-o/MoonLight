<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import apiClient from '@/api/client'
import Badge from '@/components/ui/badge.vue'
import Button from '@/components/ui/button.vue'
import { useI18n } from '@/i18n'
import { deepConfigForRequest } from './deepProbeConfig'
import DeepProbeQuote from './DeepProbeQuote.vue'

interface Config { follow: string; tier: string; threshold: number; freq: string; at_time: string; week_days: string; ids: string[] | null; version?: string }
interface Detail { version: string; tier: string; ids: string[] | null; threshold: number; planned: number; correct: number; wrong: number; invalid: number; failed: number; rate_limited: number; timeout: number; score: number | null; questions: {id:string; status:string; answer:string|null; expected:string}[] }
interface Snapshot { paused: boolean; config: Config | null; version: string; catalog: {id:string;question:string}[]; history: {id:string;created_at_unix_secs:number;detail_json:Detail}[] }
interface Quote { config:Config; fingerprint:string; target:{channel:string;model:string;key:string;endpoint:string};frequency:string;requests:number;monthly_requests:number;unit_usd:number|null;monthly_usd:number|null;input_budget:number;output_budget:number }
const props = defineProps<{targetId:string;enabled:boolean;expanded:boolean}>()
const endpoint = `/api/admin/channel-probe/targets/${  encodeURIComponent(props.targetId)  }/quiz`
const snapshot = ref<Snapshot>()
const draft = ref<Config>({follow:'independent',tier:'quick',threshold:80,freq:'week',week_days:'1',at_time:'18:00',ids:[]})
const quote = ref<Quote>()
const intent = ref<'run'|'save'>('save')
const editing = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const section = ref<HTMLElement>()
const { t, locale } = useI18n()
const tierKeys = { quick: 'deepProbe.quizQuick', standard: 'deepProbe.quizStandard', full: 'deepProbe.quizFull', custom: 'deepProbe.quizCustom' } as const
const outcomes = { correct: 'deepProbe.correct', wrong: 'deepProbe.wrong', failed: 'deepProbe.failed', timeout: 'deepProbe.timeout', rate_limited: 'deepProbe.rateLimited', invalid: 'deepProbe.invalid' } as const
function tierLabel(tier: string) {
  const key = tierKeys[tier as keyof typeof tierKeys]
  return key ? t(key) : tier
}
function outcomeLabel(outcome: string) {
  const key = outcomes[outcome as keyof typeof outcomes]
  return key ? t(key) : outcome
}
const history = computed(() => snapshot.value?.history ?? [])
const series = computed(() => {
  const config = snapshot.value?.config
  if (!config) return []
  return history.value.map(run=>run.detail_json).filter(detail=>detail.version===config.version && detail.tier===config.tier && JSON.stringify(detail.ids)===JSON.stringify(config.ids)).reverse()
})
const scores = computed(()=>series.value.flatMap(detail=>detail.score==null?[]:[detail.score]))
const threshold = computed(()=>snapshot.value?.config?.threshold ?? 80)
const latestScore = computed(() => series.value[series.value.length - 1]?.score)
const verdict = computed(()=>{
  const latest=series.value[series.value.length-1]
  if (!latest) return t('deepProbe.quizNoRun')
  if (latest.score==null) return t('deepProbe.quizNoValid')
  if (scores.value.length<3) return t('deepProbe.quizInsufficient')
  if (latest.score<50) return t('deepProbe.quizHighRisk')
  if (latest.score<threshold.value-15 || scores.value.slice(-3).every(score=>score<threshold.value)) return t('deepProbe.quizSuspected')
  return t(latest.score<threshold.value ? 'deepProbe.quizDegraded' : 'deepProbe.quizNormal')
})
const subjects = { high_school_geography: 'deepProbe.quizGeography', chinese_language_and_literature: 'deepProbe.quizChinese', education_science: 'deepProbe.quizEducation', modern_chinese_history: 'deepProbe.quizHistorySubject' } as const
function categories(detail:Detail) {
  return Object.entries(subjects).flatMap(([subject,name])=>{
    const items=detail.questions.filter(item=>item.id.split('/')[0]===subject)
    if(!items.length) return []
    const valid=items.filter(item=>item.status==='correct'||item.status==='wrong')
    return [`${t(name)} ${valid.length ? `${items.filter(item=>item.status==='correct').length}/${valid.length}` : t('deepProbe.quizNoValid')}`]
  }).join(' · ')
}
function height(score:number) {
  const low=Math.min(threshold.value,...scores.value)-3
  const high=Math.max(threshold.value,...scores.value)+3
  return 39-36*(score-low)/(high-low)
}
const points = computed(()=>scores.value.map((score,index)=>[5+190*index/Math.max(1,scores.value.length-1),height(score)].join(',')).join(' '))
async function load() {
  snapshot.value=(await apiClient.get<Snapshot>(endpoint)).data
  if(snapshot.value.config) draft.value={...snapshot.value.config, ids:[...(snapshot.value.config.ids??[])]}
}
async function perform(action:()=>Promise<void>) {
  if(busy.value) return
  busy.value=true
  error.value=''
  notice.value=''
  try { await action() } catch(reason) { const err=reason as {response?:{data?:{detail?:string}};message?:string}; error.value=err.response?.data?.detail || err.message || t('deepProbe.readFailed') } finally {busy.value=false}
}
onMounted(()=>perform(load))
function review(mode:'save'|'run') {
  return perform(async()=>{intent.value=mode;quote.value=(await apiClient.post<Quote>(`${endpoint}/quote`,{config:deepConfigForRequest('quiz',mode==='run'?snapshot.value?.config:draft.value),intent:mode})).data})
}
async function confirm() {
  await perform(async()=>{
    if(!quote.value) return
    const payload={config:deepConfigForRequest('quiz',quote.value.config),fingerprint:quote.value.fingerprint}
    if(intent.value==='run') await apiClient.post(`${endpoint}/run`,payload,{timeout:0})
    else await apiClient.put(endpoint,payload)
    quote.value=undefined;editing.value=false;await load()
    notice.value = t(intent.value === 'save' ? 'deepProbe.scheduleSaved' : 'deepProbe.quizRunSaved')
  })
  if (!quote.value) await focusControl(intent.value === 'run' ? '[data-quiz-run]' : '[data-quiz-edit]')
}
function disable() { return perform(async()=>{await apiClient.put(endpoint,{disable:true});editing.value=false;await load()}) }
async function focusControl(selector: string) {
  await nextTick()
  const target = section.value?.querySelector<HTMLElement>(selector) ?? section.value?.querySelector<HTMLElement>('[data-quiz-edit]')
  target?.focus()
}
function setEditing(value: boolean) {
  editing.value = value
  void focusControl(value ? 'select' : '[data-quiz-edit]')
}
function cancelQuote() {
  quote.value = undefined
  void focusControl(intent.value === 'save' ? '[data-review="save"]' : '[data-quiz-run]')
}
function weekday(day: number) {
  return new Intl.DateTimeFormat(locale.value, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2024, 0, day))
}
</script>

<template>
  <section v-if="expanded || snapshot?.config" ref="section" class="space-y-3 rounded-xl border border-border p-3 sm:p-4" :aria-busy="busy">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-base font-semibold">{{ t('deepProbe.quiz') }}</h3>
      <Badge v-if="snapshot" variant="outline">{{ t(snapshot.paused ? 'deepProbe.schedulePaused' : snapshot.config ? 'deepProbe.quizOn' : 'deepProbe.quizOff') }}</Badge>
    </div>
    <div v-if="snapshot?.config" class="rounded-lg bg-muted/65 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p class="font-medium">{{ t('deepProbe.quizScore') }}</p>
          <p class="text-xs text-muted-foreground">{{ t('deepProbe.threshold') }} {{ threshold }} · {{ tierLabel(snapshot.config.tier) }}</p>
        </div>
        <p v-if="latestScore != null" class="text-lg font-semibold tabular-nums">{{ t('deepProbe.quizPoints', { value: latestScore.toFixed(1) }) }}</p>
      </div>
      <svg v-if="scores.length" viewBox="0 0 200 44" role="img" class="mt-2 h-14 w-full text-primary" preserveAspectRatio="none" :aria-label="t('deepProbe.quizTrend', { value: threshold })">
        <line x1="0" x2="200" :y1="height(threshold)" :y2="height(threshold)" stroke="currentColor" stroke-dasharray="3 4" opacity=".45" vector-effect="non-scaling-stroke" />
        <polyline :points="points" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
        <circle :cx="scores.length === 1 ? 5 : 195" :cy="height(scores[scores.length - 1])" r="2.5" fill="currentColor" />
      </svg>
      <p class="mt-1 text-sm">{{ verdict }}</p>
    </div>
    <template v-if="expanded">
      <p v-if="snapshot?.paused" class="deep-probe-notice">{{ t('deepProbe.quizPaused') }}</p>
      <p v-if="!enabled" class="text-muted-foreground">{{ t('deepProbe.probeDisabled') }}</p>
      <p v-if="busy && !snapshot" role="status">{{ t('deepProbe.quizLoading') }}</p>
      <fieldset :disabled="busy || !enabled" class="min-w-0 space-y-3">
        <legend class="sr-only">{{ t('deepProbe.quiz') }}</legend>
        <p v-if="editing || quote" class="text-xs text-muted-foreground">
          C-Eval · Huang et al. · CC BY-NC-SA 4.0 ·
          <a href="https://huggingface.co/datasets/ceval/ceval-exam/tree/617524a00b307ff6f9933702f724131fe12ca7ce" target="_blank" rel="noopener" class="underline underline-offset-4 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center">{{ t('deepProbe.quizSource') }}</a>
        </p>
        <DeepProbeQuote
          v-if="quote"
          :target="quote.target"
          :frequency="quote.frequency"
          :tier="tierLabel(quote.config.tier)"
          :requests="quote.requests"
          :monthly-requests="quote.monthly_requests"
          :monthly-precision="1"
          :unit-cost="quote.unit_usd"
          :monthly-cost="quote.monthly_usd"
          :input-budget="quote.input_budget"
          :output-budget="quote.output_budget"
          :confirm-label="t(intent === 'save' ? 'deepProbe.confirmSchedule' : 'deepProbe.quizConfirmRun')"
          @confirm="confirm"
          @cancel="cancelQuote"
        />
        <template v-else-if="editing">
          <div class="deep-probe-fields">
            <label>{{ t('deepProbe.quizTier') }}
              <select v-model="draft.tier"><option v-for="(key, tier) in tierKeys" :key="tier" :value="tier">{{ t(key) }}</option></select>
            </label>
            <label>{{ t('deepProbe.threshold') }} <input v-model.number="draft.threshold" type="number" min="1" max="100"></label>
            <label>{{ t('deepProbe.scheduleSource') }}
              <select v-model="draft.follow"><option value="independent">{{ t('deepProbe.independent') }}</option><option value="channel">{{ t('deepProbe.followChannel') }}</option><option value="model">{{ t('deepProbe.followModel') }}</option></select>
            </label>
            <template v-if="draft.follow === 'independent'">
              <label>{{ t('deepProbe.frequency') }} <select v-model="draft.freq"><option value="hour">{{ t('deepProbe.hourly') }}</option><option value="day">{{ t('deepProbe.daily') }}</option><option value="week">{{ t('deepProbe.weekly') }}</option></select></label>
              <label v-if="draft.freq === 'week'">{{ t('deepProbe.weekday') }} <select v-model="draft.week_days"><option v-for="day in 7" :key="day" :value="String(day)">{{ weekday(day) }}</option></select></label>
              <label v-if="draft.freq !== 'hour'">{{ t('deepProbe.time') }} <input v-model="draft.at_time" type="time"></label>
            </template>
          </div>
          <fieldset v-if="draft.tier === 'custom'" class="min-w-0">
            <legend class="mb-1 font-medium">{{ t('deepProbe.quizQuestions') }}</legend>
            <div class="max-h-56 divide-y divide-border overflow-y-auto overscroll-contain rounded-lg border border-border bg-background">
              <label v-for="item in snapshot?.catalog" :key="item.id" class="flex min-h-11 cursor-pointer items-start gap-2 p-2">
                <input v-model="draft.ids" class="mt-1 shrink-0" type="checkbox" :value="item.id">
                <span>{{ item.question }}</span>
              </label>
            </div>
          </fieldset>
          <div class="flex flex-wrap gap-2">
            <Button data-review="save" class="h-auto min-h-11 px-3 py-2" @click="review('save')">{{ t('deepProbe.quizReview') }}</Button>
            <Button variant="outline" class="px-3" @click="setEditing(false)">{{ t('deepProbe.cancelEdit') }}</Button>
          </div>
        </template>
        <div v-else-if="snapshot" class="flex flex-wrap gap-2">
          <Button data-quiz-edit variant="outline" class="px-3" @click="setEditing(true)">{{ t(snapshot.config ? 'deepProbe.quizEdit' : 'deepProbe.quizEnable') }}</Button>
          <template v-if="snapshot.config">
            <Button data-quiz-run variant="outline" class="px-3" :disabled="snapshot.paused" @click="review('run')">{{ t('deepProbe.quizRun') }}</Button>
            <Button variant="ghost" class="px-3" @click="disable">{{ t('deepProbe.quizDisable') }}</Button>
          </template>
        </div>
      </fieldset>
      <p v-if="error" role="alert" class="text-destructive">{{ error }} <Button variant="outline" class="px-3" @click="perform(load)">{{ t('deepProbe.retry') }}</Button></p>
      <p v-if="notice" role="status" class="text-muted-foreground">{{ notice }}</p>
      <details v-if="history.length" class="rounded-lg border border-border bg-background px-3">
        <summary class="min-h-11 cursor-pointer py-3 font-medium">{{ t('deepProbe.quizHistory') }}</summary>
        <details v-for="run in history" :key="run.id" class="border-t border-border">
          <summary class="min-h-11 cursor-pointer py-3">
            {{ new Date(run.created_at_unix_secs * 1000).toLocaleString(locale) }} · {{ tierLabel(run.detail_json.tier) }} · {{ run.detail_json.score == null ? t('deepProbe.quizNoValid') : t('deepProbe.quizPoints', { value: run.detail_json.score.toFixed(1) }) }}
          </summary>
          <div class="space-y-3 pb-3">
            <p class="text-xs text-muted-foreground">{{ run.detail_json.version }} · {{ t('deepProbe.threshold') }} {{ run.detail_json.threshold }}</p>
            <dl class="grid grid-cols-2 gap-2 tabular-nums sm:grid-cols-3">
              <div v-for="(label, key) in outcomes" :key="key" class="rounded-md bg-muted p-2">
                <dt class="text-xs text-muted-foreground">{{ t(label) }}</dt>
                <dd class="font-semibold">{{ run.detail_json[key] }}</dd>
              </div>
            </dl>
            <p v-if="categories(run.detail_json)" class="text-xs text-muted-foreground">{{ categories(run.detail_json) }}</p>
            <ul class="divide-y divide-border">
              <li v-for="item in run.detail_json.questions" :key="item.id" class="space-y-1 py-2">
                <div class="flex flex-wrap items-center gap-2"><span>{{ item.id }}</span><Badge variant="outline">{{ outcomeLabel(item.status) }}</Badge></div>
                <p class="text-xs text-muted-foreground">{{ t('deepProbe.quizAnswer', { answer: item.answer ?? '—', expected: item.expected }) }}</p>
              </li>
            </ul>
          </div>
        </details>
      </details>
    </template>
  </section>
</template>
