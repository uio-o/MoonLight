<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from '@/i18n'
import {
  fetchChannelProbeTargets,
  type ChannelProbeTargetView,
  type TrafficRoute,
} from '@/api/channel-probe'

const props = defineProps<{ routes: TrafficRoute[] }>()
const { t } = useI18n()
const dimensions = computed(() => ({
  endpoint: t('traffic.endpoint'),
  model: t('traffic.model'),
  provider: t('traffic.provider'),
}))
const dimension = ref<'endpoint' | 'model' | 'provider'>('endpoint'),
  selected = ref('')
const candidates = ref<ChannelProbeTargetView[]>([]),
  choice = ref(''),
  issue = ref(''),
  looking = ref(false),
  resolveOpen = ref(false)
let generation = 0
function reset() {
  generation++
  candidates.value = []
  choice.value = ''
  issue.value = ''
  resolveOpen.value = false
  looking.value = false
}
watch([dimension, () => props.routes], () => {
  selected.value = ''
  reset()
})
const groups = computed(() => {
  const rows = new Map<
    string,
    {
      id: string
      name: string
      total: number
      success: number
      failed: number
      unknown: number
      routes: TrafficRoute[]
    }
  >()
  for (const route of props.routes) {
    const value =
      dimension.value === 'endpoint'
        ? route.api_format
        : dimension.value === 'model'
          ? route.model_name
          : route.provider_id
    const id = JSON.stringify(value),
      name = dimension.value === 'provider' ? route.provider_name || value : value
    const group = rows.get(id) ?? {
      id,
      name: name || t('chart.unknown'),
      total: 0,
      success: 0,
      failed: 0,
      unknown: 0,
      routes: [],
    }
    group.total += route.total
    group.success += route.success
    group.failed += route.failed
    group.unknown += route.unknown_source
    group.routes.push(route)
    rows.set(id, group)
  }
  return [...rows.values()].sort(
    (left, right) => right.total - left.total || left.name.localeCompare(right.name),
  )
})
const active = computed(() => groups.value.find((group) => group.id === selected.value))
function chooseGroup(id: string) {
  reset()
  selected.value = id
}
function current(routes: TrafficRoute[]) {
  const states = new Set(routes.map((route) => route.endpoint_enabled))
  return states.size !== 1
    ? t('traffic.mixedStatus')
    : states.has(true)
      ? t('ui.enabled')
      : states.has(false)
        ? t('ui.disabled')
        : t('chart.unknown')
}
async function locate(route: TrafficRoute) {
  reset()
  const ticket = generation
  looking.value = true
  resolveOpen.value = true
  try {
    const targets = await fetchChannelProbeTargets()
    if (ticket !== generation) return
    if (!route.provider_id && !route.endpoint_id && !route.key_id) {
      issue.value = t('traffic.routeIdentifierMissing')
      return
    }
    candidates.value = targets.filter(
      (target) =>
        !target.archived &&
        (!route.provider_id || target.channel_id === route.provider_id) &&
        (!route.endpoint_id || target.endpoint_id === route.endpoint_id) &&
        (!route.key_id || target.key_id === route.key_id) &&
        (!route.model_name || (target.kind === 'model' && target.model_name === route.model_name)),
    )
    if (candidates.value.length === 1) open(candidates.value[0].id)
    else if (!candidates.value.length) issue.value = t('traffic.targetNotFound')
  } catch {
    if (ticket === generation) issue.value = t('traffic.targetLoadFailed')
  } finally {
    if (ticket === generation) looking.value = false
  }
}
function open(id: string) {
  window.location.assign(`/admin/channel-probe?target_id=${encodeURIComponent(id)}`)
}
</script>

<template>
  <section class="details md:col-span-3">
    <h2>{{ t('traffic.objectDetails') }}</h2>
    <nav :aria-label="t('traffic.objectPerspectives')">
      <button
        v-for="(label, key) in dimensions"
        :key="key"
        :aria-pressed="dimension === key"
        class="min-h-11 min-w-11 px-3"
        @click="dimension = key"
      >
        {{ label }}
      </button>
    </nav>
    <p>{{ t('traffic.objectDetailsDescription') }}</p>
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th>{{ dimensions[dimension] }}</th>
            <th>{{ t('traffic.windowAttempts') }}</th>
            <th>{{ t('traffic.successAndFailure') }}</th>
            <th>{{ t('traffic.successRate') }}</th>
            <th>{{ t('traffic.unknownSource') }}</th>
            <th>{{ t('traffic.currentEndpointConfig') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="group in groups" :key="group.id">
            <td>
              <button class="min-h-11 px-2 text-left" @click="chooseGroup(group.id)">{{ group.name }} ›</button>
            </td>
            <td :data-label="t('traffic.windowAttempts')">{{ group.total }}</td>
            <td :data-label="t('traffic.successAndFailure')">{{ group.success }} / {{ group.failed }}</td>
            <td :data-label="t('traffic.successRate')">
              {{ group.total ? ((100 * group.success) / group.total).toFixed(1) + '%' : '— ' + t('traffic.zeroSamples') }}
            </td>
            <td :data-label="t('traffic.unknownSource')">{{ group.unknown }}</td>
            <td :data-label="t('traffic.currentEndpointConfig')">{{ current(group.routes) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="!groups.length">{{ t('traffic.windowEmpty') }}</p>
    <p>{{ t('traffic.windowTotal', { count: groups.reduce((sum, row) => sum + row.total, 0) }) }}</p>
    <div v-if="active">
      <h3>{{ t('traffic.routeDetails', { name: active.name }) }}</h3>
      <article v-for="(route, index) in active.routes" :key="index">
        <p>
          {{ route.provider_name || t('traffic.unknownProvider') }} / {{ route.api_format || t('traffic.unknownEndpoint') }} /
          {{ route.key_id || t('traffic.unknownKey') }} / {{ route.model_name || t('traffic.unknownModel') }} ·
          {{ t('traffic.routeAttemptSummary', { total: route.total, failed: route.failed }) }}
        </p>
        <p v-if="route.failed">{{ t('traffic.failureDetailsOnly') }}</p>
        <button class="min-h-11 px-3" @click="locate(route)">{{ t('traffic.editProbeSettings') }}</button>
      </article>
    </div>
    <div v-if="resolveOpen" aria-live="polite">
      <p v-if="looking">{{ t('traffic.locatingRoute') }}</p>
      <p v-if="issue">{{ issue }}</p>
      <template v-if="candidates.length > 1"
        ><label
          >{{ t('traffic.selectRouteToEdit') }}<select v-model="choice">
            <option value="">{{ t('traffic.selectRoutePlaceholder') }}</option>
            <option v-for="target in candidates" :key="target.id" :value="target.id">
              {{ target.channel_name }} / {{ target.key_id }} / {{ target.endpoint_id }} /
              {{ target.model_name || t('traffic.channelConnectivity') }}
            </option>
          </select></label
        ><button class="min-h-11 px-3" :disabled="!choice" @click="open(choice)">{{ t('traffic.openSelectedSettings') }}</button></template
      >
    </div>
  </section>
</template>

<style scoped>
.details {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 1rem;
}
.details h2,
.details h3 {
  font-weight: 650;
}
.details nav {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin: 0.75rem 0;
}
.details button,
.details select {
  padding: 0.35rem 0.65rem;
  min-height: 2.75rem;
  border: 1px solid var(--border);
  border-radius: 0.4rem;
  max-width: 100%;
}
.details button[aria-pressed='true'] {
  background: var(--primary);
  color: var(--primary-foreground);
}
.details p {
  margin: 0.5rem 0;
  font-size: 0.875rem;
}
.details article {
  border-top: 1px solid var(--border);
  padding: 0.5rem 0;
}
.scroll {
  overflow-x: auto;
}
table {
  border-collapse: collapse;
  width: 100%;
  white-space: nowrap;
}
th,
td {
  text-align: left;
  padding: 0.5rem;
  border-bottom: 1px solid var(--border);
}
@media (max-width: 640px) {
  table,
  tbody {
    display: block;
  }
  thead {
    display: none;
  }
  tbody tr {
    display: grid;
    grid-template-columns: 1fr 1fr;
    border-bottom: 1px solid var(--border);
    padding: 0.4rem 0;
  }
  td {
    border: 0;
    padding: 0.22rem 0.4rem;
    white-space: normal;
  }
  td:first-child {
    grid-column: 1/-1;
  }
  td[data-label]::before {
    content: attr(data-label);
    display: block;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }
}
</style>
