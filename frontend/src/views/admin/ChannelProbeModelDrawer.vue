<script setup lang="ts">
import { useScrollLock } from '@vueuse/core'
import { X } from 'lucide-vue-next'
import { FocusScope } from 'radix-vue'
import { reactive, useId } from 'vue'
import type { ChannelProbeTargetView as Target } from '@/api/channel-probe'
import Button from '@/components/ui/button.vue'
import Drawer from '@/components/ui/drawer/Drawer.vue'
import { useI18n } from '@/i18n'
import PelicanHistory from './PelicanHistory.vue'
import PelicanSettings from './PelicanSettings.vue'
import QuizSettings from './QuizSettings.vue'

defineProps<{
  target: Target
  routes: Target[]
  routeLabel: (target: Target) => string
}>()
const emit = defineEmits<{ close: []; select: [target: Target] }>()
const { t } = useI18n()
const titleId = useId()
const pelicanRevisions = reactive(new Map<string, number>())
function refreshPelicanHistory(targetId: string) {
  pelicanRevisions.set(targetId, (pelicanRevisions.get(targetId) ?? 0) + 1)
}
useScrollLock(document.documentElement, true)
</script>

<template>
  <Drawer
    open
    appear
    close-on-escape-from-input
    layout="column"
    width="sm:w-[560px] sm:max-w-[90vw]"
    panel-class="border-l-0 sm:border-l"
    backdrop-class="touch-none bg-black/30 backdrop-blur-sm"
    @close="emit('close')"
  >
    <FocusScope
      as="section"
      trapped
      loop
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      class="model-detail flex min-h-0 flex-1 flex-col"
      @unmount-auto-focus.prevent
    >
      <header class="flex shrink-0 items-start gap-3 border-b border-border px-4 py-4 sm:px-6">
        <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p class="text-sm text-muted-foreground">{{ target.channel_name || target.channel_id }}</p>
          <h2 :id="titleId" class="text-lg font-semibold">{{ target.model_name }}</h2>
        </div>
        <Button variant="ghost" size="icon" :aria-label="t('ui.closeDetails')" @click="emit('close')">
          <X class="size-5" aria-hidden="true" />
        </Button>
      </header>

      <div class="drawer-content min-h-0 overflow-y-auto overscroll-contain px-4 pb-6 pt-4 sm:px-6">
        <fieldset class="min-w-0 space-y-2">
          <legend class="text-sm font-semibold">{{ t('ui.channelProbeRoute') }}</legend>
          <p v-if="routes.length === 1" class="text-sm text-muted-foreground">{{ routeLabel(target) }}</p>
          <div v-else class="flex flex-wrap gap-2">
            <Button
              v-for="route in routes"
              :key="route.id"
              :variant="route.id === target.id ? 'secondary' : 'outline'"
              :aria-pressed="route.id === target.id"
              class="h-auto min-h-11 px-3 py-2 text-start"
              @click="emit('select', route)"
            >
              {{ routeLabel(route) }}
            </Button>
          </div>
        </fieldset>

        <div :key="target.id" class="mt-4 space-y-4">
          <slot />
          <div class="deep-probes space-y-4 border-t border-border pt-4 text-sm">
            <QuizSettings :key="String(target.enabled)" :target-id="target.id" :enabled="target.enabled" :expanded="true" />
            <section class="space-y-3 rounded-xl border border-border p-3 sm:p-4">
              <h3 class="text-base font-semibold">{{ t('deepProbe.pelican') }}</h3>
              <PelicanSettings :key="String(target.enabled)" :target-id="target.id" :enabled="target.enabled" @ran="refreshPelicanHistory" />
              <PelicanHistory :target-id="target.id" :revision="pelicanRevisions.get(target.id)" />
            </section>
          </div>
        </div>
      </div>
    </FocusScope>
  </Drawer>
</template>

<style scoped>
.drawer-content { overflow-wrap: anywhere; }
.deep-probes :deep(.deep-probe-fields) { display: grid; gap: 0.75rem; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.deep-probes :deep(.deep-probe-fields label) { display: grid; gap: 0.25rem; min-width: 0; }
.deep-probes :deep(.deep-probe-fields :is(select, input)) {
  width: 100%; min-width: 0; min-height: 44px; padding: 0.5rem;
  border: 1px solid var(--border); border-radius: 0.5rem; background: var(--background);
}
.deep-probes :deep(:is(summary, select, input, a):focus-visible) { outline: 2px solid var(--ring); outline-offset: 2px; }
.deep-probes :deep(.deep-probe-notice) { padding: 0.65rem 0.75rem; border-radius: 0.5rem; background: var(--muted); }
@media (max-width: 639px) {
  .deep-probes :deep(:is(button, summary, select, input:not([type='checkbox']))) { min-height: 44px; min-width: 44px; }
  .deep-probes :deep(:is(select, input:not([type='checkbox']))) { max-width: 100%; font-size: 16px; }
  .deep-probes :deep(.deep-probe-fields) { grid-template-columns: minmax(0, 1fr); }
}
</style>
