<script setup lang="ts">
import { onActivated, ref } from 'vue'
import type { ChannelProbeCandidate, ChannelProbeTargetView as Target } from '@/api/channel-probe'
import { newRoute, scopeKey, scopeOf } from './probeRoutes'
import ProbeRouteEditor from './ProbeRouteEditor.vue'
import ProbeRouteSave from './ProbeRouteSave.vue'
const props = defineProps<{ targets: Target[]; candidates: ChannelProbeCandidate[]; initial: Target }>()
const emit = defineEmits<{ saved: [] }>()
const routes = ref(
  props.targets.map((target) =>
    newRoute(scopeOf(target, props.candidates), target.model_name, props.targets, false),
  ),
)
const selection = ref([scopeKey(props.initial)])
const locked = ref(false)
const saveSession = ref(0)
onActivated(() => {
  const selected = routes.value.filter(route => selection.value.includes(scopeKey(route.scope)))
  if (!selected.length || !selected.every(route => route.done)) return
  for (const route of selected) {
    route.base = { ...route.values }
    route.completed.clear()
    route.done = false
    route.message = ''
  }
  locked.value = false
  saveSession.value++
})
</script>

<template>
  <section class="inline-settings" aria-label="路线检测设置">
    <fieldset :disabled="locked">
      <ProbeRouteEditor :routes="routes" :initial="scopeKey(initial)" @selection="selection = $event" />
    </fieldset>
    <ProbeRouteSave
      :key="saveSession"
      :routes="routes.filter((r) => selection.includes(scopeKey(r.scope)))"
      :blocked="routes.some(r => selection.includes(scopeKey(r.scope)) && !r.loaded)"
      @lock="locked = $event"
      @saved="emit('saved')"
    />
  </section>
</template>

<style scoped>
.inline-settings {
  padding: 12px;
  border-top: 1px solid var(--border);
}
fieldset {
  min-width: 0;
}
</style>
