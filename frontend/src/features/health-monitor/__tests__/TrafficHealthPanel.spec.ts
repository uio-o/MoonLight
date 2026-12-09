import { afterEach, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { fetchTrafficHealth } from '@/api/channel-probe'
import TrafficHealthPanel from '../TrafficHealthPanel.vue'

vi.mock('@/api/channel-probe', () => ({ fetchTrafficHealth: vi.fn() }))
let unmount: (() => void) | undefined
afterEach(() => unmount?.())

async function render(probes: Record<string, number>, missing = 0) {
  vi.mocked(fetchTrafficHealth).mockResolvedValue({
    requests: { total: 0 }, attempts: { total: 0 }, probes,
    unconfirmed_candidates: 0, requests_without_candidates: missing,
  })
  const root = document.createElement('div')
  const app = createApp(TrafficHealthPanel, { range: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' } })
  app.mount(root)
  unmount = () => app.unmount()
  await Promise.resolve()
  await nextTick()
  return root
}

it('shows all eight checks and scores only the five measured results', async () => {
  const root = await render({ total: 8, ok: 3, warn: 1, bad: 1, skip: 2, unknown: 1 })
  const [requests, attempts, probes] = root.querySelectorAll('article')
  expect(requests.textContent).toContain('暂无数据')
  expect(attempts.textContent).toContain('暂无数据')
  expect(probes.textContent).toContain('8 项')
  expect(probes.textContent).toContain('60% (3/5)')
})

it('leaves the pass rate empty when all checks were skipped or unknown', async () => {
  const root = await render({ total: 3, skip: 2, unknown: 1 })
  expect(root.querySelector('article:last-child')?.textContent).toContain('暂无可判定结果')
  expect(root.querySelector('article:last-child dd:last-child')?.textContent).toBe('')
})

it('distinguishes missing candidate records from an empty window', async () => {
  const root = await render({ total: 0 }, 1)
  const attempts = root.querySelectorAll('article')[1]
  expect(attempts.textContent).toContain('暂无可确认的出站记录')
  expect(attempts.textContent).toContain('1 个已完成请求缺少候选记录')
})

it('shows a loading state, retries failures, and keeps prior results during refresh', async () => {
  let resolveFirst!: (value: Awaited<ReturnType<typeof fetchTrafficHealth>>) => void
  vi.mocked(fetchTrafficHealth)
    .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({
      requests: { total: 4, success: 3, other_failure: 1 },
      attempts: { total: 5, success: 4, other_failure: 1, same_channel_retries: 1 },
      probes: { total: 2, ok: 1, warn: 1 },
      unconfirmed_candidates: 0,
      requests_without_candidates: 0,
    })
  const range = ref({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' })
  const host = defineComponent({ setup: () => () => h(TrafficHealthPanel, { range: range.value }) })
  const root = document.createElement('div')
  const app = createApp(host)
  app.mount(root)
  unmount = () => app.unmount()
  await nextTick()
  expect(root.querySelector('[role="status"]')?.textContent).toContain('加载中')

  resolveFirst({
    requests: { total: 4, success: 3, other_failure: 1 }, attempts: { total: 5 },
    probes: { total: 2, ok: 1, warn: 1 }, unconfirmed_candidates: 0, requests_without_candidates: 0,
  })
  await Promise.resolve()
  await nextTick()
  expect(root.textContent).toContain('4 个请求')

  range.value = { from: '2026-01-02T00:00:00Z', to: '2026-01-03T00:00:00Z' }
  await nextTick()
  await Promise.resolve()
  await nextTick()
  expect(root.querySelector('[role="alert"]')).toBeTruthy()
  expect(root.textContent).toContain('4 个请求')
  ;(root.querySelector('button') as HTMLButtonElement).click()
  await Promise.resolve()
  await nextTick()
  expect(root.querySelector('[role="alert"]')).toBeNull()
  expect(root.textContent).toContain('5 次尝试')
})
