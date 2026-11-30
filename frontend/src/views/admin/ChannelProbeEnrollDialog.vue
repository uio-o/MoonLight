<template>
  <Dialog
    open
    :title="t('ui.channelProbeEnroll')"
    :description="selected ? t('ui.channelProbeChooseModels') : t('ui.channelProbeChooseScope')"
    :persistent="saving"
    @update:open="emit('close')"
  >
    <div class="space-y-3 text-sm">
      <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
      <p v-if="loading" role="status">{{ t('ui.channelProbeLoading') }}</p>
      <Button v-else-if="error && !selected" variant="outline" @click="load">
        {{ t('ui.channelProbeRetry') }}
      </Button>
      <template v-else-if="!selected">
        <Input v-model="scopeQuery" :placeholder="t('ui.channelProbeScopeSearch')" :aria-label="t('ui.channelProbeScopeSearch')" />
        <button
          v-for="scope in visibleScopes"
          :key="JSON.stringify([scope.channel_id, scope.key_id, scope.endpoint_id])"
          type="button"
          class="block w-full rounded-md border p-3 text-left hover:bg-muted"
          @click="choose(scope)"
        >
          <strong>{{ scope.channel_name || scope.channel_id }}</strong>
          <span class="block break-words text-muted-foreground">{{ scope.label || `${scope.key_id} · ${scope.endpoint_id}` }}</span>
        </button>
        <p v-if="!visibleScopes.length">{{ scopes.length ? t('ui.channelProbeNoResults') : t('ui.channelProbeNoScopes') }}</p>
      </template>
      <template v-else>
        <p class="font-medium">{{ selected.channel_name || selected.channel_id }} · {{ selected.label || `${selected.key_id} · ${selected.endpoint_id}` }}</p>
        <p class="text-muted-foreground">{{ t('ui.channelProbeEnrollHint') }}</p>
        <Input v-if="selected.models.length" v-model="modelQuery" :placeholder="t('ui.channelProbeModelSearch')" :aria-label="t('ui.channelProbeModelSearch')" />
        <label v-for="model in visibleModels" :key="model" class="flex items-center gap-2 break-all">
          <input
            type="checkbox"
            :checked="models.has(model)"
            :disabled="saving"
            @change="toggleModel(model, $event)"
          >
          {{ model }}
        </label>
        <p v-if="!visibleModels.length">{{ selected.models.length ? t('ui.channelProbeNoResults') : t('ui.channelProbeNoModels') }}</p>
      </template>
    </div>
    <template #footer>
      <Button v-if="selected" :disabled="saving" @click="save">
        {{ saving ? t('ui.saving') : t('ui.channelProbeSave') }}
      </Button>
      <Button v-if="selected" variant="outline" :disabled="saving" @click="choose(null)">
        {{ t('ui.previousStep') }}
      </Button>
      <Button variant="outline" :disabled="saving" @click="emit('close')">{{ t('ui.channelProbeCancel') }}</Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { enrollChannelProbe, fetchChannelProbeCandidates, type ChannelProbeCandidate, type ChannelProbeTargetView } from '@/api/channel-probe'
import Button from '@/components/ui/button.vue'
import Dialog from '@/components/ui/dialog/Dialog.vue'
import Input from '@/components/ui/input.vue'
import { useI18n } from '@/i18n'
import { useConfirm } from '@/composables/useConfirm'
import { getErrorMessage } from '@/types/api-error'

const props = defineProps<{ targets: Pick<ChannelProbeTargetView, 'kind' | 'channel_id' | 'key_id' | 'endpoint_id' | 'model_name' | 'enabled'>[] }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const { t } = useI18n()
const { confirm } = useConfirm()
const scopes = ref<ChannelProbeCandidate[]>([])
const selected = ref<ChannelProbeCandidate | null>(null)
const scopeQuery = ref('')
const modelQuery = ref('')
const models = ref(new Set<string>())
const loading = ref(true)
const saving = ref(false)
const error = ref('')

const visibleScopes = computed(() => {
  const query = scopeQuery.value.trim().toLowerCase()
  return scopes.value.filter(scope => [scope.channel_name, scope.label, scope.channel_id, scope.key_id, scope.endpoint_id]
    .some(value => value.toLowerCase().includes(query)))
})
const visibleModels = computed(() => {
  const query = modelQuery.value.trim().toLowerCase()
  return [...new Set(selected.value?.models)].filter(model => model.toLowerCase().includes(query))
})

async function load() {
  loading.value = true
  error.value = ''
  try {
    scopes.value = await fetchChannelProbeCandidates()
  } catch (err) {
    error.value = getErrorMessage(err, t('ui.channelProbeLoadFailed'))
  } finally {
    loading.value = false
  }
}

function toggleModel(model: string, event: Event) {
  if ((event.target as HTMLInputElement).checked) models.value.add(model)
  else models.value.delete(model)
}

function choose(scope: ChannelProbeCandidate | null) {
  selected.value = scope
  models.value.clear()
  modelQuery.value = ''
  error.value = ''
}

async function save() {
  if (!selected.value || saving.value) return
  const { channel_id, key_id, endpoint_id } = selected.value
  const enabledModels = new Set(props.targets.filter(target => target.kind === 'model' && target.enabled &&
    target.channel_id === channel_id && target.key_id === key_id && target.endpoint_id === endpoint_id
  ).map(target => target.model_name))
  const selectedModels = [...models.value]
  const activationCount = selectedModels.filter(model => !enabledModels.has(model)).length
  saving.value = true
  error.value = ''
  try {
    if (activationCount && !await confirm({
      title: t('ui.channelProbeModelEnableCostTitleCount', { count: activationCount }),
      message: t('ui.channelProbeModelRunCostHint'),
      confirmText: t('ui.channelProbeModelRunCostConfirm'),
      cancelText: t('ui.channelProbeCancel'),
      variant: 'warning',
    })) return
    await enrollChannelProbe({ channel_id, key_id, endpoint_id, models: selectedModels })
    emit('saved')
  } catch (err) {
    error.value = getErrorMessage(err, t('ui.channelProbeEnrollFailed'))
  } finally {
    saving.value = false
  }
}

onMounted(load)
</script>
