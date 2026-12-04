import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import PelicanSettings from '../PelicanSettings.vue'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }))
vi.mock('@/api/client', () => ({ default: http }))
const mounted: Array<{ app: App; root: HTMLElement }> = []
beforeEach(() => vi.resetAllMocks())
afterEach(() => { for (const { app, root } of mounted.splice(0)) { app.unmount(); root.remove() } })
async function mount(requiresConfirmation: boolean, config: Record<string, unknown> = { source: 'independent', freq: 'week', at_time: '18:00', week_days: '1', paused: requiresConfirmation }) {
  http.get.mockResolvedValue({ data: {
    requires_confirmation: requiresConfirmation,
    config,
    enabled: true, model: 'm', channel: 'c', endpoint: 'e', key: 'k',
  } })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(PelicanSettings, { targetId: 't', enabled: true })
  app.mount(root)
  mounted.push({ app, root })
  const button = [...root.querySelectorAll('button')].find(item => item.textContent?.includes('鹈鹕检验设置')) as HTMLButtonElement
  button.click()
  for (let i = 0; i < 4; i++) { await Promise.resolve(); await nextTick() }
  return root
}
it('explains a paused inherited schedule and blocks manual deep probes', async () => {
  const root = await mount(true)
  expect(root.textContent).toContain('上游排程已变化，深检已暂停')
  expect([...root.querySelectorAll('button')].some(button => button.textContent?.includes('手动深检'))).toBe(false)
  expect([...root.querySelectorAll('button')].some(button => button.textContent?.includes('核对排程与费用'))).toBe(true)
})
it('allows manual deep probes only for a confirmed active schedule', async () => {
  const root = await mount(false)
  expect(root.textContent).toContain('深检排程已启用')
  expect([...root.querySelectorAll('button')].some(button => button.textContent?.includes('手动深检'))).toBe(true)
})
it('serializes independent, channel and model pelican requests without hidden schedule fields', async () => {
  const root = await mount(false, {
    source: 'independent', freq: 'week', at_time: '18:00', week_days: '1',
    interval_n: 7, offset_minutes: 15, paused: false,
  })
  http.post.mockImplementation(async (_url, body) => ({ data: {
    target: { channel: 'c', model: 'm', endpoint: 'e', key: 'k' },
    config: { ...body.config, freq: 'day', at_time: '09:00', week_days: '2,4' },
    frequency: '每日', monthly_runs: 30, unit_usd: null, monthly_usd: null,
    input_token_budget: 0, output_token_budget: 0,
  } }))
  http.put.mockResolvedValue({ data: {} })
  const review = async () => {
    const button = [...root.querySelectorAll('button')].find(item => item.textContent?.includes('核对排程与费用')) as HTMLButtonElement
    button.click()
    for (let i = 0; i < 4; i++) { await Promise.resolve(); await nextTick() }
  }
  const choose = async (source: string) => {
    const select = root.querySelector('select') as HTMLSelectElement
    select.value = source
    select.dispatchEvent(new Event('change'))
    await nextTick()
  }
  await review()
  expect(http.post.mock.calls[0][1]).toEqual({
    config: { source: 'independent', freq: 'week', at_time: '18:00', week_days: '1', interval_n: 7, offset_minutes: 15 },
  })
  const cancel = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('取消')) as HTMLButtonElement
  cancel.click()
  await nextTick()
  await choose('channel')
  await review()
  expect(http.post.mock.calls[1][1]).toEqual({ config: { source: 'channel' } })
  const cancelSecond = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('取消')) as HTMLButtonElement
  cancelSecond.click()
  await nextTick()
  await choose('model')
  await review()
  expect(http.post.mock.calls[2][1]).toEqual({ config: { source: 'model' } })
  const confirm = [...root.querySelectorAll('button')].find(button => button.textContent?.includes('确认启用排程')) as HTMLButtonElement
  confirm.click()
  for (let i = 0; i < 4; i++) { await Promise.resolve(); await nextTick() }
  expect(http.put.mock.calls[0][1]).toEqual({
    config: { source: 'model' },
    quote: expect.objectContaining({ config: { source: 'model' } }),
  })
})
