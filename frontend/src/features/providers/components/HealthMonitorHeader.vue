<template>
  <div class="px-6 py-3.5 border-b border-border/60">
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h3 class="text-base font-semibold">
          {{ title }}
        </h3>
        <p class="mt-1 text-xs text-muted-foreground">
          {{ description }}
        </p>
      </div>
      <div class="flex items-center gap-3">
        <Label for="health-lookback-hours" class="text-xs text-muted-foreground">{{ t('ui.lookback') }}</Label>
        <Select v-model="selectedLookbackHours">
          <SelectTrigger id="health-lookback-hours" :aria-label="t('ui.lookback')" class="h-11 w-32 border-border/60 text-base sm:h-9 sm:text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="1">
              {{ t('ui.1H5482d1a') }}
            </SelectItem>
            <SelectItem value="6">
              {{ t('ui.6Hf65d113') }}
            </SelectItem>
            <SelectItem value="12">
              {{ t('ui.12H') }}
            </SelectItem>
            <SelectItem value="24">
              {{ t('ui.24H9248356') }}
            </SelectItem>
            <SelectItem value="48">
              {{ t('ui.48H') }}
            </SelectItem>
          </SelectContent>
        </Select>
        <RefreshButton
          :loading="loading"
          @click="$emit('refresh')"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from '@/i18n'

import { computed } from 'vue'
import Label from '@/components/ui/label.vue'
import Select from '@/components/ui/select.vue'
import SelectTrigger from '@/components/ui/select-trigger.vue'
import SelectValue from '@/components/ui/select-value.vue'
import SelectContent from '@/components/ui/select-content.vue'
import SelectItem from '@/components/ui/select-item.vue'
import RefreshButton from '@/components/ui/refresh-button.vue'

const props = defineProps<{
  title: string
  description: string
  lookbackHours: string
  loading: boolean
}>()

const emit = defineEmits<{
  'update:lookbackHours': [value: string]
  refresh: []
}>()

const { t } = useI18n()

const selectedLookbackHours = computed({
  get: () => props.lookbackHours,
  set: value => emit('update:lookbackHours', value)
})

</script>
