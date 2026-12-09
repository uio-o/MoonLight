<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import Button from '@/components/ui/button.vue'
import { useI18n } from '@/i18n'

const props = defineProps<{
  target: { channel: string; endpoint: string; key: string; model: string }
  frequency: string
  requests: number
  monthlyRequests: number
  monthlyPrecision: number
  unitCost: number | null
  monthlyCost: number | null
  inputBudget: number
  outputBudget: number
  confirmLabel: string
  tier?: string
}>()
defineEmits<{ confirm: []; cancel: [] }>()
const { t, locale } = useI18n()
const heading = ref<HTMLElement>()
const currency = computed(() => new Intl.NumberFormat(locale.value, {
  style: 'currency', currency: 'USD', maximumFractionDigits: 8,
}))
const cost = (value: number | null) => value == null ? '—' : currency.value.format(value)
onMounted(() => heading.value?.focus())
</script>

<template>
  <div class="space-y-3 rounded-xl border border-primary/30 bg-muted/45 p-3 sm:p-4">
    <h4 ref="heading" tabindex="-1" class="font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
      {{ t('deepProbe.quoteTitle') }}
    </h4>
    <dl class="grid gap-3">
      <div>
        <dt class="text-xs text-muted-foreground">{{ t('deepProbe.quoteTarget') }}</dt>
        <dd class="font-medium">{{ [target.channel, target.endpoint, target.key, target.model].join(' / ') }}</dd>
      </div>
      <div>
        <dt class="text-xs text-muted-foreground">{{ t('deepProbe.frequency') }}</dt>
        <dd>{{ tier ? `${tier} · ${frequency}` : frequency }}</dd>
      </div>
      <div class="grid grid-cols-2 gap-3 border-t border-border pt-3 tabular-nums">
        <div>
          <dt>{{ t('deepProbe.perRoundRequests', { count: requests }) }}</dt>
          <dd class="font-semibold">{{ cost(unitCost) }}</dd>
        </div>
        <div>
          <dt>{{ t('deepProbe.monthlyRequests', { count: monthlyRequests.toFixed(monthlyPrecision) }) }}</dt>
          <dd class="font-semibold">{{ cost(monthlyCost) }}</dd>
        </div>
      </div>
    </dl>
    <p v-if="unitCost == null || monthlyCost == null" class="text-sm font-medium">{{ t('deepProbe.missingPrice') }}</p>
    <p class="text-xs text-muted-foreground">{{ t('deepProbe.costBudget', { input: inputBudget, output: outputBudget }) }}</p>
    <div class="flex flex-wrap gap-2">
      <Button class="h-auto min-h-11 px-3 py-2" @click="$emit('confirm')">{{ confirmLabel }}</Button>
      <Button variant="outline" class="px-3" @click="$emit('cancel')">{{ t('deepProbe.cancel') }}</Button>
    </div>
  </div>
</template>
