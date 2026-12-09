<template>
  <section class="grid gap-4 md:grid-cols-3" :aria-label="t('traffic.summary')">
    <div v-if="loading && !data" role="status" class="md:col-span-3 rounded-lg border p-6 text-sm text-muted-foreground">
      {{ t('common.loading') }}
    </div>
    <div v-if="error" role="alert" class="md:col-span-3 rounded-lg border border-destructive/40 p-4 text-sm">
      <p>{{ t('traffic.unavailable') }}</p>
      <Button class="mt-3 min-h-11" variant="outline" :disabled="loading" @click="retry">
        {{ t('ui.refresh') }}
      </Button>
    </div>
    <p v-if="loading && data" role="status" class="md:col-span-3 text-xs text-muted-foreground">
      {{ t('traffic.refreshing') }}
    </p>
    <template v-if="data">
      <article v-for="section in sections" :key="section.key" class="rounded-lg border p-4">
        <h2 class="text-sm font-semibold">{{ t(section.title) }}</h2>
        <p class="my-3 text-lg font-semibold">{{ section.key === 'probes' ? (passRate || '—') : data[section.key].total + ' ' + t(section.unit) }}</p>
        <p class="text-sm text-muted-foreground">{{ t(section.description, section.key === 'probes' ? { total: data.probes.total } : {}) }}</p>
        <p v-if="section.key === 'attempts' && data.unknown_source != null" class="my-2 text-sm">
          {{ t('traffic.sourceBreakdown', { linked: data.attempts.total - data.unknown_source, unknown: data.unknown_source }) }}
        </p>
        <p v-if="section.key !== 'probes' && !data[section.key].total" class="text-sm">
          {{ section.key === 'attempts' && (data.unconfirmed_candidates || data.requests_without_candidates) ? t('traffic.noConfirmedAttempts') : t('traffic.empty') }}
        </p>
        <p v-if="section.key === 'requests' && data.requests.total" class="mb-2 text-sm">{{ t('traffic.finalStates', { failed: data.requests.failed, cancelled: data.requests.cancelled }) }}</p>
        <dl v-if="section.key === 'probes' || data[section.key].total" class="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
          <template v-for="[code, label] in section.labels" :key="code">
            <template v-if="data[section.key][code]"><dt class="text-muted-foreground">{{ code === 'unknown' && section.key !== 'probes' ? t('traffic.unknownReason') : t(label) }}</dt><dd>{{ data[section.key][code] }}</dd></template>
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
import Button from '@/components/ui/button.vue'
import TrafficObjectDetails from './TrafficObjectDetails.vue'
import { computed, ref, watch } from 'vue'
import { fetchTrafficHealth, type TrafficHealth } from '@/api/channel-probe'

import { useI18n } from '@/i18n'

const { t } = useI18n()
const props = defineProps<{ range: { from: string; to: string } }>()
const retryKey = ref(0)
const loading = ref(false)
const requestError = ref(false)
const outcomes = [['success', 'ui.success'], ['upstream_429', 'traffic.upstream429'], ['timeout', 'traffic.timeout'], ['other_failure', 'traffic.other'], ['unknown', 'chart.unknown'], ['in_progress', 'ui.inProgress']] as const
const sections = [
  { key: 'requests', title: 'traffic.requests', unit: 'traffic.requestUnit', description: 'traffic.requestDescription', labels: [...outcomes, ['local_limit', 'traffic.local']] },
  { key: 'attempts', title: 'traffic.attempts', unit: 'traffic.attemptUnit', description: 'traffic.attemptDescription', labels: outcomes },
  { key: 'probes', title: 'traffic.probes', unit: 'traffic.probeUnit', description: 'traffic.probeDescription', labels: [['ok', 'ui.channelProbeStatusOk'], ['warn', 'ui.channelProbeStatusWarn'], ['bad', 'ui.channelProbeStatusBad'], ['skip', 'ui.channelProbeStatusSkip'], ['unknown', 'chart.unknown']] },
] as const
const data = ref<TrafficHealth>()
const error = computed(() => requestError.value)
const passRate = computed(() => {
  const { ok = 0, warn = 0, bad = 0 } = data.value?.probes ?? {}
  const measured = ok + warn + bad
  return measured ? (100 * ok / measured).toLocaleString(undefined, { maximumFractionDigits: 1 }) + '% (' + ok + '/' + measured + ')' : ''
})
function retry() {
  retryKey.value++
}

watch([() => props.range, retryKey], async ([range], _, cleanup) => {
  const controller = new AbortController()
  cleanup(() => controller.abort())
  loading.value = true
  requestError.value = false
  try {
    const result = await fetchTrafficHealth(range.from, range.to, controller.signal)
    if (!controller.signal.aborted) data.value = result
  } catch {
    if (!controller.signal.aborted) requestError.value = true
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}, { immediate: true })
</script>
