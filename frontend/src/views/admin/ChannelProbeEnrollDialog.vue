<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import {
  fetchChannelProbeCandidates,
  type ChannelProbeCandidate as Scope,
  type ChannelProbeTargetView as Target,
} from '@/api/channel-probe'
import { alias, endpoint, scopeKey, newRoute, type Route } from './probeRoutes'
import ProbeRouteEditor from './ProbeRouteEditor.vue'
import ProbeSettingsToggle from './ProbeSettingsToggle.vue'
import ProbeRouteSave from './ProbeRouteSave.vue'
const props = defineProps<{ targets: Target[] }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const scopes = ref<Scope[]>([]),
  channel = ref(''),
  key = ref(''),
  endpoints = ref<string[]>([]),
  models = ref<string[]>([]),
  editing = ref(''),
  locked = ref(false),
  loading = ref(false),
  error = ref('')
const drafts = reactive(new Map<string, Route>())
const channels = computed(() => [
  ...new Map(scopes.value.map((s) => [s.channel_id, s.channel_name])).entries(),
])
const keys = computed(() => [
  ...new Map(
    scopes.value.filter((s) => s.channel_id === channel.value).map((s) => [s.key_id, alias(s)]),
  ).entries(),
])
const available = computed(() =>
  scopes.value.filter((s) => s.channel_id === channel.value && s.key_id === key.value),
)
const selected = computed(() => available.value.filter((s) => endpoints.value.includes(s.endpoint_id)))
const names = computed(() => [...new Set(selected.value.flatMap((s) => s.models))].sort())
function draft(scope: Scope, model: string | null) {
  const id = JSON.stringify([scopeKey(scope), model])
  if (!drafts.has(id)) drafts.set(id, newRoute(scope, model, props.targets))
  return drafts.get(id)!
}
function modelRoutes(model: string) {
  return selected.value.filter((s) => s.models.includes(model)).map((s) => draft(s, model))
}
function pruneModels() {
  const visible = new Set(names.value)
  models.value = models.value.filter((name) => visible.has(name))
  if (!visible.has(editing.value)) editing.value = ''
}
const routes = computed(() => [
  ...selected.value.map((s) => draft(s, null)),
  ...names.value.filter((n) => models.value.includes(n)).flatMap(modelRoutes),
])
function reset() {
  endpoints.value = []
  models.value = []
  editing.value = ''
  drafts.clear()
}
function selectChannel() {
  key.value=''
  reset()
}
async function load() {
  loading.value = true
  error.value = ''
  try {
    scopes.value = await fetchChannelProbeCandidates()
  } catch {
    error.value = '无法读取候选渠道'
  } finally {
    loading.value = false
  }
}
onMounted(load)
</script>

<template>
  <section class="enroll-panel" aria-label="添加受检渠道">
    <header>
      <h3>添加受检渠道</h3>
      <button type="button" @click="emit('close')">关闭</button>
    </header>
    <p v-if="loading">正在读取渠道…</p>
    <button v-else-if="error" @click="load">{{ error }} · 重试</button>
    <fieldset v-else :disabled="locked">
      <div class="selectors">
        <label
          >渠道<select
            aria-label="渠道"
            v-model="channel"
            @change="selectChannel"
          >
            <option disabled value="">选择渠道</option>
            <option v-for="[id, name] in channels" :key="id" :value="id">{{ name }}</option>
          </select></label
        >
        <label
          >密钥<select aria-label="密钥" v-model="key" :disabled="!channel" @change="reset">
            <option disabled value="">选择密钥</option>
            <option v-for="[id, name] in keys" :key="id" :value="id">{{ name }}</option>
          </select></label
        >
      </div>
      <fieldset v-if="key" class="formats">
        <legend>端点格式</legend>
        <label v-for="s in available" :key="s.endpoint_id"
          ><input v-model="endpoints" @change="pruneModels" type="checkbox" :value="s.endpoint_id" />
          {{ endpoint(s)
          }}<small v-if="available.filter((other) => endpoint(other) === endpoint(s)).length > 1">
            · {{ s.endpoint_id }}</small
          ></label
        >
      </fieldset>
      <fieldset v-if="selected.length">
        <legend>模型 <small>可选，留空仅检查渠道</small></legend>
        <div v-for="model in names" :key="model" class="model-choice">
          <div class="choice">
            <label><input v-model="models" type="checkbox" :value="model" @change="editing === model && !models.includes(model) && (editing = '')" /> {{ model }}</label
            ><ProbeSettingsToggle
              v-if="models.includes(model)"
              :expanded="editing === model"
              @click="editing = editing === model ? '' : model"
            />
          </div>
          <KeepAlive v-if="models.includes(model)">
            <ProbeRouteEditor v-if="editing === model" :routes="modelRoutes(model)" />
          </KeepAlive>
        </div>
      </fieldset>
    </fieldset>
    <ProbeRouteSave v-if="routes.length" :routes="routes" @lock="locked = $event" @saved="emit('saved')" />
  </section>
</template>

<style scoped>
.enroll-panel {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 14px;
  color: var(--foreground);
}
header,
.choice,
.selectors,
.formats {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
header,
.choice {
  justify-content: space-between;
}
h3,
legend {
  font-weight: 600;
}
.selectors label {
  display: grid;
  gap: 4px;
  flex: 1;
  min-width: 120px;
}
.selectors select {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--background);
  padding: 6px;
}
.enroll-panel fieldset {
  min-width: 0;
}
.formats,
fieldset > legend,
.selectors {
  margin-top: 10px;
}
small {
  font-weight: 400;
  color: var(--muted-foreground);
}
.model-choice {
  border-bottom: 1px solid var(--border);
  padding: 6px 0;
}
.choice button,
header button {
  color: var(--primary);
  padding: 4px 8px;
}
input {
  accent-color: var(--primary);
}
</style>
