import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import QuizSettings from '../QuizSettings.vue'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }))
vi.mock('@/api/client', () => ({ default: http }))
const mounted: Array<{ app: App; root: HTMLElement }> = []
beforeEach(() => vi.resetAllMocks())
afterEach(() => { for (const { app, root } of mounted.splice(0)) { app.unmount(); root.remove() } })
async function settle() {
  for (let i = 0; i < 4; i++) { await Promise.resolve(); await nextTick() }
}
async function mount() {
  http.get.mockResolvedValue({ data: {
    paused: false,
    config: {
      follow: 'independent', tier: 'quick', threshold: 80,
      freq: 'week', at_time: '18:00', week_days: '1',
      interval_n: 7, offset_minutes: 15, ids: null, version: 'v1',
    },
    version: 'v1', catalog: [], history: [],
  } })
  http.post.mockImplementation(async (_url, body) => ({ data: {
    config: { ...body.config, freq: 'day', at_time: '09:00', week_days: '2,4' },
    fingerprint: 'test', target: { channel: 'c', model: 'm', key: 'k', endpoint: 'e' },
    frequency: '每日', requests: 12, monthly_requests: 30, unit_usd: null, monthly_usd: null,
    input_budget: 0, output_budget: 0,
  } }))
  http.put.mockResolvedValue({ data: {} })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(QuizSettings, { targetId: 't', enabled: true, expanded: true })
  app.mount(root)
  mounted.push({ app, root })
  await settle()
  const edit = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('调整题库计划')) as HTMLButtonElement
  edit.click()
  await settle()
  return root
}
function sourceSelect(root: HTMLElement) {
  return [...root.querySelectorAll('select')].find(select => [...select.options].some(option => option.value === 'channel')) as HTMLSelectElement
}
async function choose(root: HTMLElement, source: string) {
  const select = sourceSelect(root)
  select.value = source
  select.dispatchEvent(new Event('change'))
  await nextTick()
}
async function review(root: HTMLElement) {
  const button = [...root.querySelectorAll('button')].find(item => item.textContent?.includes('核对计划与费用')) as HTMLButtonElement
  button.click()
  await settle()
}
it('serializes independent, channel and model quiz requests without hidden schedule fields', async () => {
  const root = await mount()
  await review(root)
  expect(http.post.mock.calls[0][1]).toEqual({
    config: { follow: 'independent', tier: 'quick', threshold: 80, ids: [], freq: 'week', at_time: '18:00', week_days: '1', interval_n: 7, offset_minutes: 15 },
    intent: 'save',
  })
  const cancel = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('取消')) as HTMLButtonElement
  cancel.click()
  await settle()
  await choose(root, 'channel')
  await review(root)
  expect(http.post.mock.calls[1][1]).toEqual({
    config: { follow: 'channel', tier: 'quick', threshold: 80, ids: [] },
    intent: 'save',
  })
  const cancelSecond = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('取消')) as HTMLButtonElement
  cancelSecond.click()
  await settle()
  await choose(root, 'model')
  await review(root)
  expect(http.post.mock.calls[2][1]).toEqual({
    config: { follow: 'model', tier: 'quick', threshold: 80, ids: [] },
    intent: 'save',
  })
  const confirm = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('确认启用排程')) as HTMLButtonElement
  confirm.click()
  await settle()
  expect(http.put.mock.calls[0][1]).toEqual({
    config: { follow: 'model', tier: 'quick', threshold: 80, ids: [] },
    fingerprint: 'test',
  })
})
