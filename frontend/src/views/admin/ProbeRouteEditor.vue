<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { alias, deepSource, endpoint, followsSchedule, loadRoute, scopeKey, type Route, type Values } from './probeRoutes'
const props = defineProps<{ routes: Route[]; initial?: string }>()
const emit = defineEmits<{ selection: [ids: string[]] }>()
const selection = ref<string[]>([]),
  error = ref(''),
  loading = ref(false)
const selected = computed(() =>
  props.routes.filter((route) => selection.value.includes(scopeKey(route.scope))),
)
watch(
  () => props.routes.map((route) => scopeKey(route.scope)).join('|'),
  () => {
    selection.value = [props.initial ?? scopeKey(props.routes[0].scope)]
  },
  { immediate: true },
)
let generation = 0
async function load() {
  const version = ++generation
  loading.value = true
  error.value = ''
  try {
    await Promise.all(selected.value.map(loadRoute))
  } catch {
    if (version === generation) error.value = '无法读取现有设置，请重试'
  } finally {
    if (version === generation) loading.value = false
  }
}
watch(selected, load, { immediate: true })
watch(selection, (ids) => emit('selection', [...ids]), { immediate: true, deep: true })
function value(field: keyof Values) {
  const values = new Set(selected.value.map((route) => String(route.values[field])))
  return values.size === 1 ? [...values][0] : ''
}
function update(field: keyof Values, event: Event) {
  const raw = (event.target as HTMLInputElement).value
  if (!raw) return
  for (const route of selected.value)
    Object.assign(route.values, {
      [field]:
        field === 'interval_n' || field === 'offset_minutes'
          ? Number(raw)
          : ['enabled', 'quiz', 'pelican'].includes(field)
            ? raw === 'true'
            : raw,
    })
}
const fields: {
  key: keyof Values
  label: string
  options: [string, string][]
  section?: 'quiz' | 'pelican'
}[] = [
  {
    key: 'freq',
    label: '连通检测周期',
    options: [
      ['min', '每 N 分钟'],
      ['hour', '每 N 小时'],
      ['day', '每日'],
      ['week', '每周'],
    ],
  },
  {
    key: 'quiz',
    label: '题库检验',
    options: [
      ['false', '未启用'],
      ['true', '启用'],
    ],
  },
  {
    key: 'tier',
    label: '题库档位',
    section: 'quiz',
    options: [
      ['quick', '快速 · 12 题'],
      ['standard', '标准 · 23 题'],
      ['full', '完整 · 46 题'],
    ],
  },
  {
    key: 'quizFreq',
    label: '题库间隔',
    section: 'quiz',
    options: [
      ['hour', '每小时'],
      ['day', '每日'],
      ['week', '每周'],
    ],
  },
  {
    key: 'pelican',
    label: '鹈鹕检验',
    options: [
      ['false', '未启用'],
      ['true', '启用'],
    ],
  },
  {
    key: 'pelicanFreq',
    label: '鹈鹕周期',
    section: 'pelican',
    options: [
      ['day', '每日'],
      ['week', '每周'],
    ],
  },
]
const label = (r: Route) => `${alias(r.scope)  } / ${  endpoint(r.scope)}`
const locked = (field: keyof Values) => field === 'quizFreq'
  ? selected.value.some(route => followsSchedule(route, 'quiz'))
  : ['pelicanFreq', 'days', 'time'].includes(field) && selected.value.some(route => followsSchedule(route, 'pelican'))
const followed = computed(() => selected.value.flatMap(route => (['quiz', 'pelican'] as const).flatMap(kind => {
  const source = deepSource(route, kind)
  return followsSchedule(route, kind) ? [`${alias(route.scope)} / ${endpoint(route.scope)} · ${kind === 'quiz' ? '题库' : '鹈鹕'}跟随${source === 'channel' ? '渠道' : '模型'}连通排程`] : []
})))
</script>

<template>
  <section class="route-editor">
    <h4>设置 · {{ routes[0].scope.channel_name }} / {{ routes[0].model || '渠道连通' }}</h4>
    <div class="scope-options">
      <label v-for="route in routes" :key="scopeKey(route.scope)"
        ><input v-model="selection" type="checkbox" :value="scopeKey(route.scope)" />
        {{ label(route) }}</label
      >
    </div>
    <p>
      应用范围：{{ selected.map(label).join('、') || '请选择路线'
      }}<template v-if="selected.length > 1"> · 统一应用至所选路线，仅保存手动修改的字段</template>
    </p>
    <p v-if="loading">正在读取设置…</p>
    <div v-if="followed.length" class="notice"><b>深检排程由连通检测决定</b><p v-for="item in followed" :key="item">{{ item }}</p><p>频率、星期和时间已禁用；请修改对应的连通检测排程。</p></div>
    <button v-if="error" type="button" @click="load">{{ error }}</button>
    <fieldset v-else-if="selected.length" class="form-grid">
      <label v-if="initial"
        >连通检测<select :value="value('enabled')" @change="update('enabled', $event)">
          <option v-if="!value('enabled')" disabled value="">各端点不同</option>
          <option value="true">开启</option>
          <option value="false">关闭</option>
        </select></label
      >
      <template v-for="field in fields" :key="field.key"
        ><label
          v-if="
            (!field.section || selected.some((r) => r.values[field.section!])) &&
            (routes[0].model || field.key === 'freq')
          "
          >{{ field.label }}
          <select :aria-label="field.label" :disabled="locked(field.key)" :value="value(field.key)" @change="update(field.key, $event)">
            <option v-if="!value(field.key)" value="" disabled>各端点不同</option>
            <option v-if="field.key === 'tier' && value('tier') === 'custom'" value="custom">
              自定义题库
            </option>
            <option v-for="[id, name] in field.options" :key="id" :value="id">{{ name }}</option>
          </select>
        </label>
        <label v-if="field.key === 'freq' && selected.some((r) => ['min', 'hour'].includes(r.values.freq))"
          >连通检测间隔<input
            type="number"
            min="1"
            max="65535"
            :placeholder="value('interval_n') || '各端点不同'"
            :value="value('interval_n')"
            @input="update('interval_n', $event)"
        /></label>
      </template>
      <label v-if="initial && selected.some(r=>['min','hour'].includes(r.values.freq))">错峰分钟<input type="number" min="0" max="59" :placeholder="value('offset_minutes') || '各端点不同'" :value="value('offset_minutes')" @input="update('offset_minutes',$event)"></label>
      <label v-if="selected.some((r) => ['day', 'week'].includes(r.values.freq))"
        >连通检测时间<input type="time" :value="value('at_time')" @input="update('at_time', $event)"
      /></label>
      <label v-if="selected.some((r) => r.values.freq === 'week')"
        >连通检测星期<input
          :placeholder="value('week_days') || '各端点不同'"
          :value="value('week_days')"
          @input="update('week_days', $event)"
      /></label>
      <label v-if="initial && routes[0].model"
        >探针消息<input
          :placeholder="value('probe_message') || '输入探针消息'"
          :value="value('probe_message')"
          @input="update('probe_message', $event)"
      /></label>
      <label v-if="selected.some((r) => r.values.pelican && r.values.pelicanFreq === 'week')"
        >鹈鹕执行日<select :disabled="locked('days')" :value="value('days')" @change="update('days', $event)">
          <option v-if="!value('days')" disabled value="">各端点不同</option>
          <option v-for="day in 7" :key="day" :value="String(day)">
            星期{{ '一二三四五六日'[day - 1] }}
          </option>
        </select></label
      >
      <label v-if="selected.some((r) => r.values.pelican)"
        >鹈鹕时间 <small v-if="!value('time')">各端点不同</small
        ><input type="time" :disabled="locked('time')" :value="value('time')" @input="update('time', $event)"
      /></label>
    </fieldset>
  </section>
</template>

<style scoped>
.route-editor {
  padding: 12px;
  background: var(--muted);
  border-radius: 8px;
}
.scope-options,
.form-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
}
.route-editor h4 {
  font-weight: 600;
}
.route-editor p {
  margin: 6px 0;
  color: var(--muted-foreground);
}
.form-grid label {
  display: grid;
  gap: 3px;
  font-size: 12px;
}
.form-grid input,
.form-grid select {
  background: var(--background);
  border: 1px solid var(--border);
  padding: 5px;
  border-radius: 5px;
  max-width: 100%;
  width: 132px;
}
</style>
