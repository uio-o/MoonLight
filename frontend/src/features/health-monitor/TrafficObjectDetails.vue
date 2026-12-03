<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  fetchChannelProbeTargets,
  type ChannelProbeTargetView,
  type TrafficRoute,
} from '@/api/channel-probe'
const props = defineProps<{ routes: TrafficRoute[] }>()
const dimensions = { endpoint: '端点', model: '模型', provider: '提供商' } as const
const dimension = ref<keyof typeof dimensions>('endpoint'),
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
      name: name || '未知',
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
    ? '多种状态'
    : states.has(true)
      ? '已启用'
      : states.has(false)
        ? '已暂停'
        : '未知'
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
      issue.value = '缺少路线标识'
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
    else if (!candidates.value.length) issue.value = '未找到对应检测目标'
  } catch {
    if (ticket === generation) issue.value = '检测设置读取失败，请重试'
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
    <h2>窗口内对象明细</h2>
    <nav aria-label="明细视角">
      <button
        v-for="(label, key) in dimensions"
        :key="key"
        :aria-pressed="dimension === key"
        @click="dimension = key"
      >
        {{ label }}
      </button>
    </nav>
    <p>按所选维度汇总窗口内全部确认出站记录，含来源未知。已纳入检测的对象即使零样本也会列出。</p>
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th>{{ dimensions[dimension] }}</th>
            <th>窗口尝试</th>
            <th>成功 / 失败</th>
            <th>成功率</th>
            <th>来源未知</th>
            <th>当前端点配置</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="group in groups" :key="group.id">
            <td>
              <button @click="chooseGroup(group.id)">{{ group.name }} ›</button>
            </td>
            <td data-label="窗口尝试">{{ group.total }}</td>
            <td data-label="成功 / 失败">{{ group.success }} / {{ group.failed }}</td>
            <td data-label="成功率">
              {{ group.total ? ((100 * group.success) / group.total).toFixed(1) + '%' : '— 零样本' }}
            </td>
            <td data-label="来源未知">{{ group.unknown }}</td>
            <td data-label="当前端点配置">{{ current(group.routes) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="!groups.length">本窗口零样本</p>
    <p>窗口合计 {{ groups.reduce((sum, row) => sum + row.total, 0) }} 次</p>
    <div v-if="active">
      <h3>{{ active.name }} · 路线明细</h3>
      <article v-for="(route, index) in active.routes" :key="index">
        <p>
          {{ route.provider_name || '提供商未知' }} / {{ route.api_format || '端点未知' }} /
          {{ route.key_id || '密钥未知' }} / {{ route.model_name || '模型未知' }} ·
          {{ route.total }} 次尝试，失败 {{ route.failed }} 次
        </p>
        <p v-if="route.failed">当前明细仅汇总失败次数，可查看对应路线记录</p>
        <button @click="locate(route)">编辑检测设置</button>
      </article>
    </div>
    <div v-if="resolveOpen" aria-live="polite">
      <p v-if="looking">正在定位路线…</p>
      <p v-if="issue">{{ issue }}</p>
      <template v-if="candidates.length > 1"
        ><label
          >选择要编辑的路线<select v-model="choice">
            <option value="">请选择密钥、端点与模型</option>
            <option v-for="target in candidates" :key="target.id" :value="target.id">
              {{ target.channel_name }} / {{ target.key_id }} / {{ target.endpoint_id }} /
              {{ target.model_name || '渠道连通' }}
            </option>
          </select></label
        ><button :disabled="!choice" @click="open(choice)">打开所选设置</button></template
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
  gap: 0.5rem;
  margin: 0.75rem 0;
}
.details button,
.details select {
  padding: 0.35rem 0.65rem;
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
