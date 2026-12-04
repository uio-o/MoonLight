import { beforeEach, expect, it, vi } from 'vitest'
import { newRoute, prepare, requests, sampleRate, saveRoute, connectionRequests } from '../probeRoutes'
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
  expect(route.done).toBe(false)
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
  expect(route.done).toBe(false)
  expect(http.post).toHaveBeenCalledTimes(1)
  expect(http.patch).not.toHaveBeenCalled()
})
it('starts a fresh dirty baseline after saving so a second edit is not discarded', async () => {
  const target = structuredClone(original),
    route = newRoute(scope, 'm', [target], false)
  route.loaded = true
  route.values.interval_n = 7
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/targets') ? { targets: [target] } : { config: null },
  }))
  http.patch.mockImplementation(async (_url, patch) => {
    Object.assign(target, patch)
    return { data: target }
  })
  await saveRoute(route)
  expect(route.done).toBe(false)
  expect(route.base.interval_n).toBe(7)
  expect(route.values.interval_n).toBe(7)
  expect([...route.completed]).toEqual([])

  route.values.interval_n = 9
  expect(route.base.interval_n).not.toBe(route.values.interval_n)
  expect(connectionRequests(route)).toBe(1)
  await saveRoute(route)
  expect(http.patch).toHaveBeenCalledTimes(2)
  expect(route.base.interval_n).toBe(9)
  expect(route.done).toBe(false)
  expect(route.message).toBe('已保存')
})
it('saves a second deep-probe edit on the fresh baseline', async () => {
  const target = structuredClone(original),
    route = newRoute(scope, 'm', [target], false)
  route.loaded = true
  route.configs = { quiz: { tier: 'quick', follow: 'independent', freq: 'week' }, pelican: null }
  Object.assign(route.base, { quiz: true, tier: 'quick', quizFreq: 'week' })
  Object.assign(route.values, { quiz: true, tier: 'full', quizFreq: 'week' })
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/targets') ? { targets: [target] } : { config: url.endsWith('/quiz') ? route.configs.quiz : null },
  }))
  http.post.mockImplementation(async (_url, body) => ({ data: { config: body.config, fingerprint: 'test', unit_usd: null } }))
  http.put.mockImplementation(async (_url, body) => {
    if (body.config) route.configs.quiz = body.config
    return { data: {} }
  })
  await saveRoute(route)
  expect(route.base.tier).toBe('full')
  expect(route.done).toBe(false)
  route.values.tier = 'standard'
  expect(requests(route, 'quiz')).toBe(23)
  await saveRoute(route)
  expect(route.base.tier).toBe('standard')
  expect(http.put).toHaveBeenCalledTimes(2)
})
it('resets only the saved route and keeps another route dirty', async () => {
  const targets = [original, { ...structuredClone(original), id: 't2', endpoint_id: 'e2', interval_n: 2 }],
    first = newRoute(scope, 'm', targets, false),
    second = newRoute({ ...scope, endpoint_id: 'e2' }, 'm', targets, false)
  first.loaded = second.loaded = true
  first.values.interval_n = 8
  second.values.interval_n = 4
  http.get.mockImplementation(async () => ({ data: { targets } }))
  http.patch.mockImplementation(async (url, patch) => {
    const target = targets.find(item => url.endsWith(`/targets/${item.id}`))!
    Object.assign(target, patch)
    return { data: target }
  })
  await saveRoute(first)
  expect(first.done).toBe(false)
  expect(first.base.interval_n).toBe(8)
  expect(second.base.interval_n).toBe(2)
  expect(second.values.interval_n).toBe(4)
})
it.each(['channel', 'model'])('rejects standalone schedule edits when deep probes follow %s', async source => {
  const target = structuredClone(original),
    route = newRoute(scope, 'm', [target], false)
  route.loaded = true
  route.configs = {
    quiz: { follow: source, freq: 'day' },
    pelican: { source, freq: 'week', at_time: '09:30', week_days: '2,4' },
  }
  Object.assign(route.base, { quiz: true, quizFreq: 'day', pelican: true, pelicanFreq: 'week', time: '09:30', days: '2,4' })
  Object.assign(route.values, route.base)
  route.values.quizFreq = 'week'
  await expect(prepare(route)).rejects.toThrow(`题库跟随${source === 'channel' ? '渠道' : '模型'}排程`)
  route.values.quizFreq = 'day'
  route.values.time = '18:00'
  await expect(saveRoute(route)).rejects.toThrow(`鹈鹕跟随${source === 'channel' ? '渠道' : '模型'}排程`)
  expect(http.patch).not.toHaveBeenCalled()
  expect(http.put).not.toHaveBeenCalled()
})
it.each(['channel', 'model'])('serializes followed quiz requests without hidden schedule fields for %s', async follow => {
  const target = structuredClone(original),
    route = newRoute(scope, 'm', [target], false)
  route.loaded = true
  route.configs = {
    quiz: { follow, tier: 'quick', threshold: 80, ids: null, freq: 'day', at_time: '09:00', week_days: '2,4', interval_n: 7, offset_minutes: 15 },
    pelican: null,
  }
  Object.assign(route.base, { quiz: true, tier: 'quick', quizFreq: 'day' })
  Object.assign(route.values, { quiz: true, tier: 'full', quizFreq: 'day' })
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/targets') ? { targets: [target] } : { config: route.configs.quiz },
  }))
  http.post.mockImplementation(async (_url, body) => ({ data: {
    config: { ...body.config, freq: 'day', at_time: '09:00', week_days: '2,4' },
    fingerprint: 'test', unit_usd: null,
  } }))
  http.put.mockResolvedValue({ data: {} })
  await saveRoute(route)
  expect(http.post.mock.calls[0][1]).toEqual({
    config: { follow, tier: 'full', threshold: 80, ids: null },
    intent: 'save',
  })
  expect(http.put.mock.calls[0][1]).toEqual({
    config: { follow, tier: 'full', threshold: 80, ids: null },
    fingerprint: 'test',
  })
})
it.each(['channel', 'model'])('serializes followed pelican quote and save requests for %s', async source => {
  const target = structuredClone(original),
    route = newRoute(scope, 'm', [target], false)
  route.loaded = true
  route.configs = {
    quiz: null,
    pelican: { source, freq: 'day', at_time: '09:00', week_days: '2,4', interval_n: 7, offset_minutes: 15 },
  }
  Object.assign(route.base, { pelican: false, pelicanFreq: 'day', time: '09:00', days: '2,4' })
  Object.assign(route.values, { pelican: true, pelicanFreq: 'day', time: '09:00', days: '2,4' })
  http.get.mockImplementation(async (url: string) => ({
    data: url.endsWith('/targets') ? { targets: [target] } : { config: route.configs.pelican },
  }))
  http.post.mockImplementation(async (_url, body) => ({ data: {
    config: { ...body.config, freq: 'day', at_time: '09:00', week_days: '2,4', interval_n: 7, offset_minutes: 15 },
    fingerprint: 'test', unit_usd: null,
  } }))
  http.put.mockResolvedValue({ data: {} })
  await saveRoute(route)
  expect(http.post.mock.calls[0][1]).toEqual({ config: { source }, intent: 'save' })
  expect(http.put.mock.calls[0][1]).toEqual({
    config: { source },
    quote: expect.objectContaining({ config: { source } }),
  })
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
