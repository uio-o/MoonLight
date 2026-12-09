<script setup lang="ts">
import { onBeforeUnmount, ref, useId, watch } from 'vue'
import { fetchChannelProbeRuns, fetchPelicanArtwork, rescorePelicanArtwork, type ChannelProbeRun } from '@/api/channel-probe'
import Button from '@/components/ui/button.vue'
import Badge from '@/components/ui/badge.vue'
import { useI18n } from '@/i18n'

const props = defineProps<{ targetId: string; revision?: number }>()
const { t, locale } = useI18n()
const historyId = useId()
const runs = ref<ChannelProbeRun[]>([])
const imageUrl = ref('')
const selected = ref('')
const source = ref('')
const dimensions = ['deepProbe.scoreRun', 'deepProbe.scorePelican', 'deepProbe.scoreBicycle', 'deepProbe.scoreRiding', 'deepProbe.scoreAnimation', 'deepProbe.scoreCompleteness'] as const
function summary(run: ChannelProbeRun) {
  return (run.detail_json ?? {}) as { has_artwork?: boolean; artwork_expired?: boolean; scoring_failed?: boolean; preview?: boolean; scores?: (number | null)[]; evidence?: (string | null)[]; total?: number; verdict?: string }
}
const error = ref('')
const expanded = ref(false)
const busy = ref(false)
const artworkBusy = ref(false)
let request = 0
let expiryTimer: ReturnType<typeof setTimeout> | undefined
const rescoring = ref('')

function clearPreview() {
  clearTimeout(expiryTimer)
  request++
  selected.value = ''
  artworkBusy.value = false
  source.value = ''
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
  imageUrl.value = ''
}

function markExpired(run: ChannelProbeRun) {
  run.detail_json = { ...summary(run), has_artwork: false, artwork_expired: true }
  if (selected.value === run.id) clearPreview()
}

const artworkRemaining = (run: ChannelProbeRun) => (run.created_at_unix_secs + 7 * 86_400) * 1000 - Date.now()

function retainResultFocus(runId: string) {
  const heading = document.getElementById(`${historyId}-${runId}`)
  if (heading?.closest('article')?.contains(document.activeElement)) heading.focus()
}

async function rescore(run: ChannelProbeRun) {
  if (busy.value || rescoring.value || !summary(run).has_artwork || !summary(run).scoring_failed) return
  if (artworkRemaining(run) <= 0) {
    retainResultFocus(run.id)
    markExpired(run)
    return
  }
  clearPreview()
  const current = request
  rescoring.value = run.id
  error.value = ''
  try {
    const updated = await rescorePelicanArtwork(run.id)
    if (request === current) {
      retainResultFocus(run.id)
      runs.value = runs.value.map(item => item.id === run.id ? updated : item)
    }
  } catch (reason) {
    if (request !== current) return
    const failure = reason as { response?: { status?: number; data?: { detail?: string } } }
    if (failure.response?.status === 404) {
      retainResultFocus(run.id)
      markExpired(run)
    } else error.value = failure.response?.data?.detail || t('deepProbe.rescoreFailed')
  } finally {
    rescoring.value = ''
  }
}

async function loadHistory() {
  clearPreview()
  error.value = ''
  const current = request
  busy.value = true
  try {
    const result = await fetchChannelProbeRuns({ target_id: props.targetId, kind: 'pelican', limit: 30 })
    if (current === request) {
      runs.value = result
      for (const run of runs.value) {
        if (summary(run).has_artwork && artworkRemaining(run) <= 0) markExpired(run)
      }
    }
  } catch (reason) {
    const failure = reason as { response?: { data?: { detail?: string } } }
    if (current === request) error.value = failure.response?.data?.detail || t('deepProbe.historyError')
  } finally {
    if (current === request) busy.value = false
  }
}

function toggleHistory() {
  expanded.value = !expanded.value
  if (expanded.value) void loadHistory()
  else {
    busy.value = false
    clearPreview()
  }
}

async function preview(run: ChannelProbeRun) {
  if (rescoring.value || busy.value) return
  const id = run.id
  if (selected.value === id) {
    clearPreview()
    error.value = ''
    return
  }
  if (artworkRemaining(run) <= 0) {
    retainResultFocus(id)
    markExpired(run)
    return
  }
  clearPreview()
  const current = request
  selected.value = id
  artworkBusy.value = true
  error.value = ''
  try {
    const svg = await fetchPelicanArtwork(id)
    if (request !== current) return
    const remaining = artworkRemaining(run)
    if (remaining <= 0) {
      retainResultFocus(id)
      markExpired(run)
      return
    }
    source.value = svg
    if (summary(run).preview) imageUrl.value = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    expiryTimer = setTimeout(() => {
      retainResultFocus(id)
      markExpired(run)
    }, remaining)
  } catch (reason) {
    if (request !== current) return
    const failure = reason as { response?: { status?: number; data?: { detail?: string } } }
    if (failure.response?.status === 404) {
      retainResultFocus(id)
      markExpired(run)
    } else {
      clearPreview()
      error.value = failure.response?.data?.detail || t('deepProbe.artworkError')
    }
  } finally {
    if (request === current) artworkBusy.value = false
  }
}

function showSource() {
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
  imageUrl.value = ''
}

watch(() => props.revision, () => { if (expanded.value) void loadHistory() })
onBeforeUnmount(clearPreview)
</script>

<template>
  <div class="space-y-3">
    <Button variant="outline" class="px-3" :aria-expanded="expanded" :aria-controls="historyId" @click="toggleHistory">{{ t('deepProbe.history') }}</Button>
    <div v-show="expanded" :id="historyId" class="space-y-3">
      <p class="text-xs text-muted-foreground">{{ t('deepProbe.artworkRetention') }}</p>
      <p v-if="busy" role="status">{{ t('deepProbe.historyLoading') }}</p>
      <p v-else-if="!runs.length && !error" class="text-muted-foreground">{{ t('deepProbe.historyEmpty') }}</p>
      <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
      <article v-for="run in runs" :key="run.id" class="space-y-3 rounded-lg border border-border bg-background p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h4 :id="`${historyId}-${run.id}`" tabindex="-1" class="font-medium focus-visible:outline focus-visible:outline-ring">
            <time :datetime="new Date(run.created_at_unix_secs * 1000).toISOString()">{{ new Date(run.created_at_unix_secs * 1000).toLocaleString(locale) }}</time>
          </h4>
          <Badge v-if="summary(run).total != null" variant="secondary" class="tabular-nums">{{ summary(run).total }}/12 · {{ summary(run).verdict }}</Badge>
        </div>
        <p v-if="run.reason && run.reason !== summary(run).verdict" class="text-muted-foreground">{{ run.reason }}</p>
        <dl v-if="summary(run).scores" class="divide-y divide-border text-sm">
          <div v-for="(dimension, index) in dimensions" :key="dimension" class="grid grid-cols-[minmax(5rem,auto)_1fr] gap-2 py-2">
            <dt>{{ t(dimension) }}</dt>
            <dd><b class="tabular-nums">{{ summary(run).scores?.[index] ?? '—' }}</b> <span class="text-muted-foreground">{{ summary(run).evidence?.[index] }}</span></dd>
          </div>
        </dl>
        <p v-if="summary(run).artwork_expired" class="text-muted-foreground">{{ t('deepProbe.artworkExpired') }}</p>
        <div v-if="summary(run).has_artwork" class="flex flex-wrap gap-2">
          <Button variant="outline" class="px-3" :disabled="busy || !!rescoring" :aria-expanded="selected === run.id" @click="preview(run)">{{ t(selected === run.id ? 'deepProbe.hideArtwork' : 'deepProbe.showArtwork') }}</Button>
          <Button v-if="summary(run).scoring_failed" variant="outline" class="px-3 aria-disabled:opacity-50" :aria-disabled="busy || !!rescoring" @click="rescore(run)">{{ t(rescoring === run.id ? 'deepProbe.rescoring' : 'deepProbe.rescore') }}</Button>
        </div>
        <p v-if="selected === run.id && artworkBusy" role="status">{{ t('deepProbe.artworkLoading') }}</p>
        <figure v-if="selected === run.id && source && !imageUrl" class="rounded-lg bg-muted p-3">
          <figcaption class="mb-2 text-xs font-medium">{{ t('deepProbe.artworkSource') }}</figcaption>
          <pre class="max-h-96 overflow-auto whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{{ source }}</pre>
        </figure>
        <img v-if="selected === run.id && imageUrl" :src="imageUrl" :alt="t('deepProbe.artworkAlt')" class="block max-h-96 w-full rounded-lg border border-border bg-muted object-contain" @error="showSource">
      </article>
    </div>
  </div>
</template>
