<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { fetchChannelProbeRuns, fetchPelicanArtwork, rescorePelicanArtwork, type ChannelProbeRun } from '@/api/channel-probe'

const props = defineProps<{ targetId: string }>()
const runs = ref<ChannelProbeRun[]>([])
const imageUrl = ref('')
const selected = ref('')
const source = ref('')
const dimensions = ['运行','鹈鹕特征','自行车结构','骑乘','动画','完成度']
function summary(run: ChannelProbeRun) {
  return (run.detail_json ?? {}) as { has_artwork?: boolean; artwork_expired?: boolean; scoring_failed?: boolean; preview?: boolean; scores?: (number | null)[]; evidence?: (string | null)[]; total?: number; verdict?: string }
}
const error = ref('')
const expanded = ref(false)
const busy = ref(false)
let request = 0
let expiryTimer: ReturnType<typeof setTimeout> | undefined
const rescoring = ref('')

function clearPreview() {
  clearTimeout(expiryTimer)
  request++
  selected.value = ''
  source.value = ''
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
  imageUrl.value = ''
}

function markExpired(run: ChannelProbeRun) {
  run.detail_json = { ...summary(run), has_artwork: false, artwork_expired: true }
  if (selected.value === run.id) clearPreview()
}

async function rescore(run: ChannelProbeRun) {
  clearPreview()
  const current = request
  rescoring.value = run.id
  error.value = ''
  try {
    const updated = await rescorePelicanArtwork(run.id)
    if (request === current) runs.value = runs.value.map(item => item.id === run.id ? updated : item)
  } catch (reason) {
    if (request !== current) return
    const failure = reason as { response?: { status?: number; data?: { detail?: string } } }
    if (failure.response?.status === 404) markExpired(run)
    else error.value = failure.response?.data?.detail || '重新评分失败'
  } finally {
    rescoring.value = ''
  }
}

async function toggleHistory() {
  clearPreview()
  expanded.value = !expanded.value
  error.value = ''
  if (!expanded.value) return
  const current = request
  busy.value = true
  try {
    const result = await fetchChannelProbeRuns({ target_id: props.targetId, kind: 'pelican', limit: 30 })
    if (current === request) runs.value = result
  } catch {
    if (current === request) error.value = '读取作品历史失败'
  } finally {
    if (current === request) busy.value = false
  }
}

async function preview(run: ChannelProbeRun) {
  const id = run.id
  clearPreview()
  const current = request
  selected.value = id
  error.value = ''
  try {
    const svg = await fetchPelicanArtwork(id)
    if (request !== current) return
    const remaining = (run.created_at_unix_secs + 7 * 86_400) * 1000 - Date.now()
    if (remaining <= 0) {
      markExpired(run)
      return
    }
    if (summary(run).preview) imageUrl.value = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    else source.value = svg
    expiryTimer = setTimeout(() => markExpired(run), remaining)
  } catch (reason) {
    if (request !== current) return
    if ((reason as { response?: { status?: number } }).response?.status === 404) markExpired(run)
    else error.value = '作品不可预览'
  }
}

watch(() => props.targetId, () => {
  clearPreview()
  expanded.value = false
  runs.value = []
  error.value = ''
})
onBeforeUnmount(clearPreview)
</script>

<template>
  <section>
    <button type="button" :aria-expanded="expanded" @click="toggleHistory">鹈鹕作品历史</button>
    <template v-if="expanded">
      <p v-if="busy">正在读取历史…</p>
      <p v-else-if="!runs.length && !error">暂无鹈鹕检验记录</p>
      <p v-if="error" role="status">{{ error }}</p>
      <article v-for="run in runs" :key="run.id">
        <time>{{ new Date(run.created_at_unix_secs * 1000).toLocaleString() }}</time>
        <span>{{ run.reason }}</span>
        <dl v-if="summary(run).scores"><template v-for="(dimension,index) in dimensions" :key="dimension"><dt>{{ dimension }}</dt><dd>{{ summary(run).scores?.[index] ?? '—' }} {{ summary(run).evidence?.[index] }}</dd></template></dl>
        <p v-if="summary(run).total != null">{{ summary(run).total }}/12 · {{ summary(run).verdict }}</p>
        <p v-if="summary(run).artwork_expired">原作已到期清理</p>
        <button v-if="summary(run).has_artwork" type="button" @click="preview(run)">查看作品</button>
        <button v-if="summary(run).has_artwork && summary(run).scoring_failed" type="button" :disabled="!!rescoring" @click="rescore(run)">重新评分</button>
        <pre v-if="selected === run.id && source">{{ source }}</pre>
        <img v-if="selected === run.id && imageUrl" :src="imageUrl" alt="本次鹈鹕骑自行车作品" style="display:block;max-width:100%">
      </article>
    </template>
  </section>
</template>

<style scoped>
section { margin-top: .75rem; }
article { display: grid; gap: .4rem; padding: .75rem 0; border-bottom: 1px solid var(--border); }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem .75rem; }
button { justify-self: start; border: 1px solid var(--border); border-radius: .35rem; padding: .25rem .5rem; }
pre { max-height: 24rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
