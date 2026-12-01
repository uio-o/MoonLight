<script setup lang="ts">
import { ChevronRight } from 'lucide-vue-next'
defineProps<{ expanded: boolean }>()
</script>

<template>
  <button type="button" :aria-expanded="expanded" class="probe-settings-toggle">
    设置 <ChevronRight aria-hidden="true" :class="{ expanded }" />
  </button>
</template>

<style scoped>
.probe-settings-toggle { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.probe-settings-toggle svg { width: 14px; height: 14px; }
.expanded { transform: rotate(90deg); }
</style>
