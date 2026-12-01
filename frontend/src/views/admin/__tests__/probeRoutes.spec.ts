import { beforeEach, expect, it, vi } from 'vitest'
import { newRoute, prepare, requests, sampleRate, saveRoute } from '../probeRoutes'
import type { ChannelProbeTargetView as Target } from '@/api/channel-probe'
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() }))
vi.mock('@/api/client', () => ({ default: http }))
const scope = {
  channel_id: 'c',
  channel_name: 'C',
  key_id: 'k',
  endpoint_id: 'e',
  label: 'K · Chat',
  models: ['m'],
}
const original = {
  ...scope,
  id: 't',
  kind: 'model',
  enabled: true,
  model_name: 'm',
  freq: 'hour',
  interval_n: 3,
  history: [{ status: 'bad', at_unix_secs: 100 }],
} as unknown as Target
beforeEach(() => vi.resetAllMocks())
it('counts a shared window by samples and excludes disabled, old and skipped observations', () => {
  const now = 90000
  const target = (ok: number, bad: number, enabled = true): Target => ({
    ...original,
    enabled,
    history: [
      ...Array.from({ length: ok }, () => ({ status: 'ok' as const, at_unix_secs: now })),
      ...Array.from({ length: bad }, () => ({ status: 'bad' as const, at_unix_secs: now })),
      { status: 'bad', at_unix_secs: 1 },
      { status: 'skip', at_unix_secs: now },
    ],
  })
  expect(sampleRate([target(9, 1), target(1, 1), target(0, 20, false)], now)).toBe('10/12')
})
it('keeps confirmed steps after a failed deep write, including a lost success response', async () => {
  const target = structuredClone(original),
    route = newRoute(scope, 'm', [target], false)
  route.loaded = true
  Object.assign(route.values, { quiz: true, tier: 'full', pelican: true, interval_n: 7 })
  const configs: Record<string, unknown> = {}
  let fail = true
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/targets') ? { targets: [target] } : { config: configs[url] ?? null },
  }))
  http.patch.mockImplementation(async (_url, patch) => {
    Object.assign(target, patch)
    return { data: target }
  })
  http.post.mockImplementation(async (_url, body) => ({
    data: { config: body.config, fingerprint: 'test', unit_usd: null },
  }))
  http.put.mockImplementation(async (url: string, body) => {
    configs[url] = body.config
    if (fail && url.endsWith('/pelican')) {
      fail = false
      throw Error('response lost')
    }
    return { data: {} }
  })
  await expect(saveRoute(route)).rejects.toThrow('response lost')
  expect(route.done).toBe(false)
  expect([...route.completed]).toEqual(['cadence', 'quiz'])
  await saveRoute(route)
  expect(route.done).toBe(true)
  expect(http.patch).toHaveBeenCalledTimes(1)
  expect(http.put).toHaveBeenCalledTimes(2)
  expect(target.history).toEqual(original.history)
})
it('reads an existing target after enrollment response loss and does not enroll it twice', async () => {
  const route = newRoute(scope, 'm', [])
  let targets: Target[] = []
  http.get.mockImplementation(async () => ({ data: { targets } }))
  http.post.mockImplementation(async () => {
    targets = [original]
    throw Error('interrupted')
  })
  await expect(saveRoute(route)).rejects.toThrow('interrupted')
  await saveRoute(route)
  expect(route.done).toBe(true)
  expect(http.post).toHaveBeenCalledTimes(1)
  expect(http.patch).not.toHaveBeenCalled()
})
it('looks up the catalog once for two new full-quiz routes', async () => {
  http.get.mockResolvedValue({ data: [{ provider_model_name: 'm', effective_price_per_request: 0.02 }] })
  const routes = [scope, { ...scope, endpoint_id: 'r' }].map((s) => newRoute(s, 'm', []))
  const prices = new Map()
  for (const route of routes) {
    Object.assign(route.values, { quiz: true, tier: 'full' })
    await prepare(route, prices)
    expect(route.price?.effective_price_per_request).toBe(0.02)
  }
  expect(routes.reduce((n, r) => n + requests(r, 'quiz'), 0)).toBe(92)
  expect(http.get).toHaveBeenCalledTimes(1)
  expect(http.post).not.toHaveBeenCalled()
})
