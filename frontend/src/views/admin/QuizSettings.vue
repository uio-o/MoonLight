<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import apiClient from '@/api/client'
import { deepConfigForRequest } from './deepProbeConfig'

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
const tiers: Record<string,string> = {quick:'快速 12 题',standard:'标准 23 题',full:'完整 46 题',custom:'自定义题库'}
const labels: Record<string,string> = {correct:'正确',wrong:'答错',timeout:'超时',rate_limited:'限流',invalid:'无有效选项',failed:'请求失败'}
const history = computed(() => snapshot.value?.history ?? [])
const series = computed(() => {
  const config = snapshot.value?.config
  if (!config) return []
  return history.value.map(run=>run.detail_json).filter(detail=>detail.version===config.version && detail.tier===config.tier && JSON.stringify(detail.ids)===JSON.stringify(config.ids)).reverse()
})
const scores = computed(()=>series.value.flatMap(detail=>detail.score==null?[]:[detail.score]))
const threshold = computed(()=>snapshot.value?.config?.threshold ?? 80)
const verdict = computed(()=>{
  const latest=series.value[series.value.length-1]
  if (!latest) return '尚无检验'
  if (latest.score==null) return '无有效答题'
  if (scores.value.length<3) return '样本不足'
  if (latest.score<50) return '高风险'
  if (latest.score<threshold.value-15 || scores.value.slice(-3).every(score=>score<threshold.value)) return '疑似降智'
  return latest.score<threshold.value?'降智':'正常'
})
const subjects: Record<string,string> = {high_school_geography:'高中地理',chinese_language_and_literature:'中国语言文学',education_science:'教育学',modern_chinese_history:'中国近现代史'}
function categories(detail:Detail) {
  return Object.entries(subjects).flatMap(([subject,name])=>{
    const items=detail.questions.filter(item=>item.id.split('/')[0]===subject)
    if(!items.length) return []
    const valid=items.filter(item=>item.status==='correct'||item.status==='wrong')
    return [`${name} ${valid.length?`${items.filter(item=>item.status==='correct').length}/${valid.length}`:'无有效答题'}`]
  }).join(' · ')
}
function height(score:number) {
  const low=Math.min(threshold.value,...scores.value)-3
  const high=Math.max(threshold.value,...scores.value)+3
  return 39-36*(score-low)/(high-low)
}
const points = computed(()=>scores.value.map((score,index)=>[5+190*index/Math.max(1,scores.value.length-1),height(score)].join(',')).join(' '))
function fee(value:number|null) { return value == null ? '缺少模型价格，暂无法估算' : new Intl.NumberFormat('zh-CN',{style:'currency',currency:'USD',maximumFractionDigits:8}).format(value) }
async function load() {
  snapshot.value=(await apiClient.get<Snapshot>(endpoint)).data
  if(snapshot.value.config) draft.value={...snapshot.value.config, ids:[...(snapshot.value.config.ids??[])]}
}
async function perform(action:()=>Promise<void>) {
  if(busy.value) return
  busy.value=true
  error.value=''
  try { await action() } catch(reason) { const err=reason as {response?:{data?:{detail?:string}};message?:string}; error.value=err.response?.data?.detail || err.message || '读取失败' } finally {busy.value=false}
}
onMounted(()=>perform(load))
function review(mode:'save'|'run') {
  return perform(async()=>{intent.value=mode;quote.value=(await apiClient.post<Quote>(`${endpoint}/quote`,{config:deepConfigForRequest('quiz',mode==='run'?snapshot.value?.config:draft.value),intent:mode})).data})
}
function confirm() {
  return perform(async()=>{
    if(!quote.value) return
    const payload={config:deepConfigForRequest('quiz',quote.value.config),fingerprint:quote.value.fingerprint}
    if(intent.value==='run') await apiClient.post(`${endpoint}/run`,payload,{timeout:0})
    else await apiClient.put(endpoint,payload)
    quote.value=undefined;editing.value=false;await load()
  })
}
function disable() { return perform(async()=>{await apiClient.put(endpoint,{disable:true});editing.value=false;await load()}) }
</script>

<template>
  <section
    v-if="expanded || snapshot?.config"
    class="quiz"
  >
    <div
      v-if="snapshot?.config"
      class="trend"
    >
      <b>题库检验得分</b> · {{ verdict }} <span v-if="series[series.length-1]?.score != null">{{ series[series.length-1]?.score?.toFixed(1) }} 分</span>
      <svg
        v-if="scores.length"
        viewBox="0 0 200 44"
        role="img"
        :aria-label="'得分走势，阈值 '+threshold"
      ><line
        x1="0"
        x2="200"
        :y1="height(threshold)"
        :y2="height(threshold)"
        stroke="currentColor"
        stroke-dasharray="3 4"
        opacity=".45"
      /><polyline
        :points="points"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
      /><circle
        :cx="scores.length===1?5:195"
        :cy="height(scores[scores.length-1])"
        r="2.5"
        fill="currentColor"
      /></svg>
    </div>
    <template v-if="expanded">
      <p v-if="snapshot?.paused">排程或题库版本已变化，请重新核对计划与费用。</p>
      <fieldset :disabled="busy || !enabled">
        <legend>题库检验</legend>
        <p v-if="editing || quote">
          C-Eval · Huang 等 · CC BY-NC-SA 4.0 · <a
            href="https://huggingface.co/datasets/ceval/ceval-exam/tree/617524a00b307ff6f9933702f724131fe12ca7ce"
            target="_blank"
            rel="noopener"
          >题源与版本</a>
        </p>
        <p v-if="!enabled">
          请先启用该模型的监控探针。
        </p>
        <p v-else-if="snapshot && !snapshot.config">
          已关闭
        </p>
        <template v-if="quote">
          <p>{{ quote.target.channel }} / {{ quote.target.endpoint }} / {{ quote.target.key }} / {{ quote.target.model }}</p><p>{{ tiers[quote.config.tier] }} · {{ quote.frequency }} · 每轮 {{ quote.requests }} 请求，每月约 {{ quote.monthly_requests.toFixed(1) }} 请求</p>
          <p>每轮 {{ fee(quote.unit_usd) }}，每月 {{ fee(quote.monthly_usd) }}</p><p>按本轮输入 {{ quote.input_budget }} token 预算、输出 {{ quote.output_budget }} token 上限估算，费用归属所选渠道密钥。</p>
          <button @click="confirm">
            {{ intent==='save'?'确认启用排程':'确认运行一轮' }}
          </button><button @click="quote=undefined">
            取消
          </button>
        </template>
        <template v-else-if="editing">
          <label>题库 <select v-model="draft.tier" aria-label="题库"><option
            v-for="(label,key) in tiers"
            :key="key"
            :value="key"
          >{{ label }}</option></select></label>
          <div
            v-if="draft.tier==='custom'"
            class="choices"
          >
            <label
              v-for="item in snapshot?.catalog"
              :key="item.id"
            ><input
              v-model="draft.ids"
              type="checkbox"
              :value="item.id"
            >{{ item.question }}</label>
          </div>
          <label>排程来源 <select v-model="draft.follow"><option value="independent">独立排程</option><option value="channel">跟随渠道</option><option value="model">跟随模型</option></select></label>
          <label v-if="draft.follow==='independent'">频率 <select v-model="draft.freq" aria-label="频率"><option value="hour">每小时</option><option value="day">每日</option><option value="week">每周</option></select></label>
          <label v-if="draft.follow==='independent' && draft.freq==='week'">星期 <select v-model="draft.week_days"><option
            v-for="day in 7"
            :key="day"
            :value="String(day)"
          >{{ '一二三四五六日'[day-1] }}</option></select></label>
          <label v-if="draft.follow==='independent' && draft.freq!=='hour'">时间 <input
            v-model="draft.at_time"
            type="time"
          ></label><label>阈值 <input
            v-model.number="draft.threshold"
            type="number"
            min="1"
            max="100"
          ></label>
          <button @click="review('save')">
            核对计划与费用
          </button><button @click="editing=false">
            取消编辑
          </button>
        </template>
        <template v-else-if="snapshot">
          <button @click="editing=true">
            {{ snapshot.config?'调整题库计划':'开启题库检验' }}
          </button><template v-if="snapshot.config">
            <button :disabled="snapshot.paused" @click="review('run')">
              手动检验
            </button><button @click="disable">
              关闭题库检验
            </button>
          </template>
        </template>
      </fieldset>
      <details v-if="history.length">
        <summary>题库版本与历史</summary><details
          v-for="run in history"
          :key="run.id"
        >
          <summary>{{ new Date(run.created_at_unix_secs*1000).toLocaleString() }} · {{ tiers[run.detail_json.tier] }} · {{ run.detail_json.score==null?'无有效答题':run.detail_json.score.toFixed(1)+' 分' }}</summary>
          <p>{{ run.detail_json.version }} · 阈值 {{ run.detail_json.threshold }}</p><p>正确 {{ run.detail_json.correct }}，答错 {{ run.detail_json.wrong }}，超时 {{ run.detail_json.timeout }}，限流 {{ run.detail_json.rate_limited }}，无有效选项 {{ run.detail_json.invalid }}，请求失败 {{ run.detail_json.failed }}</p>
          <p>{{ categories(run.detail_json) }}</p>
          <ul>
            <li
              v-for="item in run.detail_json.questions"
              :key="item.id"
            >
              {{ item.id }} · {{ labels[item.status] }} · 作答 {{ item.answer??'—' }} / 标准 {{ item.expected }}
            </li>
          </ul>
        </details>
      </details>
      <p
        v-if="error"
        role="status"
      >
        {{ error }} <button @click="perform(load)">
          重试
        </button>
      </p>
    </template>
  </section>
</template>

<style scoped>
.quiz {padding:.6rem 0;color:var(--foreground);font-size:.875rem;overflow-wrap:anywhere}.quiz fieldset {border:0;padding:.4rem 0}.quiz legend,.trend b {font-weight:600}.quiz label,.quiz button {margin:.25rem .5rem .25rem 0}.quiz select,.quiz input:not([type=checkbox]),.quiz button {border:1px solid var(--border);border-radius:.35rem;padding:.25rem .45rem}.quiz button:disabled {opacity:.5}.quiz input[type=number] {width:4rem}.choices {max-height:12rem;overflow:auto}.choices label {display:block}.trend svg {width:12rem;height:2.8rem;vertical-align:middle}.quiz summary {cursor:pointer}
</style>
