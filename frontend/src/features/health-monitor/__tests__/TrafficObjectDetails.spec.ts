import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import TrafficObjectDetails from '../TrafficObjectDetails.vue'
import type { TrafficRoute } from '@/api/channel-probe'

const fetchTargets = vi.hoisted(() => vi.fn().mockResolvedValue([]))
vi.mock('@/api/channel-probe', () => ({ fetchChannelProbeTargets: fetchTargets }))
const mounted: Array<{ app: App; root: HTMLElement }> = []
afterEach(() => { for (const { app, root } of mounted.splice(0)) { app.unmount(); root.remove() } })
const route = (model: string | null, failed: number, success: number, unknown: number): TrafficRoute => ({
  provider_id: 'p', provider_name: 'P', endpoint_id: 'e', key_id: 'k', api_format: 'chat',
  endpoint_enabled: true, model_name: model, total: failed + success, failed, success, unknown_source: unknown,
})
async function mount(routes: TrafficRoute[]) {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(TrafficObjectDetails, { routes })
  app.mount(root)
  mounted.push({ app, root })
  await nextTick()
  return root
}
it('keeps failover failures and unknown model evidence visible by model', async () => {
  const root = await mount([route('model-a', 1, 0, 0), route('model-b', 0, 1, 0), route(null, 1, 0, 1)])
  const model = [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === '模型') as HTMLButtonElement
  model.click()
  await nextTick()
  expect(root.textContent).toContain('model-a')
  expect(root.textContent).toContain('model-b')
  expect(root.textContent).toContain('未知')
  const rows = [...root.querySelectorAll('tbody tr')]
  const cells = (row: Element | undefined) => [...(row?.querySelectorAll('td') ?? [])].map(cell => cell.textContent?.trim())
  expect(cells(rows.find(row => row.textContent?.includes('model-a')))?.[2]).toBe('0 / 1')
  expect(cells(rows.find(row => row.textContent?.includes('未知')))?.[2]).toBe('0 / 1')
})
it('summarizes failed attempts separately from successful attempts', async () => {
  const root = await mount([route('model-a', 2, 1, 0)])
  const rows = [...root.querySelectorAll('tbody tr')]
  expect([...rows[0].querySelectorAll('td')][2].textContent?.trim()).toBe('1 / 2')
  expect(rows[0].textContent).toContain('33.3%')
})
