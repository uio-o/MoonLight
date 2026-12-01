import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import ChannelProbeEnrollDialog from '../ChannelProbeEnrollDialog.vue'
import type { ChannelProbeTargetView as Target } from '@/api/channel-probe'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/api/client', () => ({ default: http }))
const base = '/api/admin/channel-probe'
const first = {
  channel_id: 'channel',
  channel_name: '渠道',
  key_id: 'primary',
  endpoint_id: 'chat',
  label: '主密钥 · Chat',
  models: ['existing', 'new', 'paused'],
}
const second = { ...first, endpoint_id: 'responses', label: '主密钥 · Responses' }
const backup = { ...first, key_id: 'backup', label: '备用 · Chat', models: ['other'] }
let targets: Target[], app: App, root: HTMLElement
function stored(model: string | null, enabled: boolean, scope = first): Target {
  return {
    ...scope,
    id: scope.key_id + scope.endpoint_id + (model ?? ''),
    model_name: model,
    kind: model ? 'model' : 'channel',
    enabled,
    history: [],
    freq: 'hour',
    interval_n: 1,
  } as unknown as Target
}
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}
async function mount() {
  root = document.createElement('div')
  document.body.append(root)
  app = createApp(ChannelProbeEnrollDialog, { targets })
  app.mount(root)
  await flush()
}
async function select(label: string, value: string) {
  const field = root.querySelector<HTMLSelectElement>(`select[aria-label="${  label  }"]`)!
  field.value = value
  field.dispatchEvent(new Event('change'))
  await flush()
}
async function check(name: string) {
  const label = [...root.querySelectorAll('label')].find((item) => item.textContent?.trim() === name)!
  label.querySelector('input')!.click()
  await flush()
}
async function click(name: string) {
  const button = [...root.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)!
  button.click()
  await flush()
}
async function choose() {
  await mount()
  await select('渠道', 'channel')
  await select('密钥', 'primary')
  await check('Chat')
}
beforeEach(() => {
  vi.resetAllMocks()
  targets = [stored(null, true), stored('existing', true), stored('paused', false)]
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/candidates')
      ? { candidates: [first, second, backup] }
      : url.endsWith('/targets')
        ? { targets }
        : { config: null },
  }))
  http.post.mockImplementation(async (url: string, body) => {
    if (url.endsWith('/enroll'))
      for (const name of body.models.length ? body.models : [null]) {
        const scope = [first, second, backup].find(
          (s) => s.endpoint_id === body.endpoint_id && s.key_id === body.key_id,
        )!
        const t = stored(name, true, scope)
        targets = targets.filter((row) => row.id !== t.id).concat(t)
      }
    return { data: {} }
  })
})
afterEach(() => {
  app.unmount()
  root.remove()
})
describe('inline enrollment', () => {
  it.each(['new', 'paused'])(
    'reviews only the activation of %s and cancels without writing',
    async (name) => {
      await choose()
      await check('existing')
      await check(name)
      await click('保存')
      expect(root.textContent).toContain('连通 1 次/轮')
      await click('取消')
      expect(http.post).not.toHaveBeenCalled()
      await click('保存')
      await click('确认并保存')
      expect(http.post).toHaveBeenCalledExactlyOnceWith(
        `${base  }/enroll`,
        expect.objectContaining({ models: [name] }),
      )
    },
  )
  it('preserves the enabled route on duplicate selection', async () => {
    await choose()
    await check('existing')
    await click('保存')
    expect(root.textContent).toContain('已保存')
    expect(http.post).not.toHaveBeenCalled()
  })
  it('saves a channel alone, deduplicates models and clears them when changing keys', async () => {
    await choose()
    await check('Responses')
    expect(
      [...root.querySelectorAll('.choice label')].filter((label) => label.textContent?.trim() === 'new'),
    ).toHaveLength(1)
    await check('new')
    await select('密钥', 'backup')
    await check('Chat')
    expect(root.textContent).not.toContain('existing')
    await click('保存')
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`${base  }/enroll`, {
      channel_id: 'channel',
      key_id: 'backup',
      endpoint_id: 'chat',
      models: [],
    })
  })
  it('recovers from a candidates read failure', async () => {
    http.get.mockRejectedValueOnce(Error('unavailable'))
    await mount()
    await click('无法读取候选渠道 · 重试')
    expect(root.querySelector('select')).toBeTruthy()
    expect(http.post).not.toHaveBeenCalled()
  })
})
