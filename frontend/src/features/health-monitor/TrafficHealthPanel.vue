<template>
  <section class="grid gap-4 md:grid-cols-3" :aria-label="t('traffic.summary')">
    <p v-if="error" role="alert">{{ t('traffic.unavailable') }}</p>
    <template v-else-if="data">
      <article v-for="section in sections" :key="section.key" class="rounded-lg border p-4">
        <h2 class="text-sm font-semibold">{{ t(section.title) }}</h2>
        <p class="my-3 text-lg font-semibold">{{ section.key === 'probes' ? (passRate || '—') : data[section.key].total + ' ' + t(section.unit) }}</p>
        <p class="text-sm text-muted-foreground">{{ section.key === 'requests' ? '使用记录按请求 ID 去重' : section.key === 'attempts' ? '仅计确认出站的候选记录，每次重试单独计算' : '渠道与模型主动检查 · 共 ' + data.probes.total + ' 项' }}</p>
        <p v-if="section.key==='attempts' && data.unknown_source != null" class="my-2 text-sm">已关联用户 {{ data.attempts.total - data.unknown_source }} 次 · 来源未知 {{ data.unknown_source }} 次</p>
        <p v-if="section.key !== 'probes' && !data[section.key].total" class="text-sm">
          {{ section.key === 'attempts' && (data.unconfirmed_candidates || data.requests_without_candidates) ? t('traffic.noConfirmedAttempts') : t('traffic.empty') }}
        </p>
        <p v-if="section.key === 'requests' && data.requests.total" class="mb-2 text-sm">{{ t('traffic.finalStates', { failed: data.requests.failed, cancelled: data.requests.cancelled }) }}</p>
        <dl v-if="section.key === 'probes' || data[section.key].total" class="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
          <template v-for="[code, label] in section.labels" :key="code">
            <template v-if="data[section.key][code]"><dt class="text-muted-foreground">{{ code === 'unknown' && section.key !== 'probes' ? '原因未知' : t(label) }}</dt><dd>{{ data[section.key][code] }}</dd></template>
          </template>
          <template v-if="section.key === 'probes'">
            <dt>{{ t('traffic.pass') }}</dt><dd>{{ passRate }}</dd>
          </template>
        </dl>
        <p v-if="section.key === 'probes' && data.probes.total > 0 && !passRate" class="mt-2 text-xs text-muted-foreground">{{ t('traffic.noScorableChecks') }}</p>
        <p v-if="section.key === 'attempts' && data.unconfirmed_candidates" class="mt-2 text-xs">{{ t('traffic.unconfirmed', { count: data.unconfirmed_candidates }) }}</p>
        <p v-if="section.key === 'attempts' && data.requests_without_candidates" class="mt-2 text-xs">{{ t('traffic.missing', { count: data.requests_without_candidates }) }}</p>
        <p v-if="section.key === 'attempts' && data.attempts.total" class="mt-2 text-xs">{{ t('traffic.retries', { retry: data.attempts.same_channel_retries, switch: data.attempts.channel_switches }) }}</p>
      </article>
      <TrafficObjectDetails v-if="data.routes" :routes="data.routes" />
    </template>
  </section>
</template>

<script setup lang="ts">
import TrafficObjectDetails from './TrafficObjectDetails.vue'
import { computed, ref, watch } from 'vue'
import { fetchTrafficHealth, type TrafficHealth } from '@/api/channel-probe'

import { useI18n } from '@/i18n'

const { t } = useI18n()
const props = defineProps<{ range: { from: string; to: string } }>()
const outcomes = [['success', 'ui.success'], ['upstream_429', 'traffic.upstream429'], ['timeout', 'traffic.timeout'], ['other_failure', 'traffic.other'], ['unknown', 'chart.unknown'], ['in_progress', 'ui.inProgress']] as const
const sections = [
  { key: 'requests', title: 'traffic.requests', unit: 'traffic.requestUnit', labels: [...outcomes, ['local_limit', 'traffic.local']] },
  { key: 'attempts', title: 'traffic.attempts', unit: 'traffic.attemptUnit', labels: outcomes },
  { key: 'probes', title: 'traffic.probes', unit: 'traffic.probeUnit', labels: [['ok', 'ui.channelProbeStatusOk'], ['warn', 'ui.channelProbeStatusWarn'], ['bad', 'ui.channelProbeStatusBad'], ['skip', 'ui.channelProbeStatusSkip'], ['unknown', 'chart.unknown']] },
] as const
const data = ref<TrafficHealth>()
const error = ref(false)
const passRate = computed(() => {
  const { ok = 0, warn = 0, bad = 0 } = data.value?.probes ?? {}
  const measured = ok + warn + bad
  return measured ? (100 * ok / measured).toLocaleString(undefined, { maximumFractionDigits: 1 }) + '% (' + ok + '/' + measured + ')' : ''
})
watch(() => props.range, async (range, _, cleanup) => {
  const controller = new AbortController()
  cleanup(() => controller.abort())
  data.value = undefined
  error.value = false
  try {
    const result = await fetchTrafficHealth(range.from, range.to, controller.signal)
    if (!controller.signal.aborted) data.value = result
  } catch {
    if (!controller.signal.aborted) error.value = true
  }
}, { immediate: true })
</script>
