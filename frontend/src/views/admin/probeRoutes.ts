import apiClient from '@/api/client'
import { deepConfigForRequest } from './deepProbeConfig'
import { getProviderModels } from '@/api/endpoints/models'
import type { Model } from '@/api/endpoints/types'
import {
  enrollChannelProbe,
  fetchChannelProbeTargets,
  patchChannelProbeTarget,
  type ChannelProbeTargetView as Target,
  type ChannelProbeCandidate as Scope,
} from '@/api/channel-probe'

export function scopeKey(scope: Pick<Scope, 'channel_id' | 'key_id' | 'endpoint_id'>) {
  return JSON.stringify([scope.channel_id, scope.key_id, scope.endpoint_id])
}
export function endpoint(scope: Scope) {
  return scope.label.split(' · ').pop() || scope.endpoint_id
}
export function alias(scope: Scope) {
  return scope.label.includes(' · ') ? scope.label.split(' · ').slice(0, -1).join(' · ') : scope.key_id
}
export function scopeOf(target: Target, candidates: Scope[]): Scope {
  return (
    candidates.find((scope) => scopeKey(scope) === scopeKey(target)) ?? {
      ...target,
      label: target.endpoint_id,
      models: target.model_name ? [target.model_name] : [],
    }
  )
}
export function sampleRate(routes: Target[], now: number) {
  const cells = routes
    .filter((route) => route.enabled)
    .flatMap((route) => route.history)
    .filter(
      (cell) =>
        cell.at_unix_secs >= now - 86400 &&
        cell.at_unix_secs <= now &&
        ['ok', 'warn', 'bad'].includes(cell.status),
    )
  return cells.length ? `${cells.filter((cell) => cell.status === 'ok').length  }/${  cells.length}` : '—'
}
export interface Values {
  enabled: boolean
  freq: string
  interval_n: number
  offset_minutes: number
  at_time: string
  week_days: string
  probe_message: string
  quiz: boolean
  tier: string
  quizFreq: string
  pelican: boolean
  pelicanFreq: string
  time: string
  days: string
}
type Config = Record<string, unknown>
export type Deep = 'quiz' | 'pelican'
interface Quote {
  config: Config
  fingerprint: string
  unit_usd: number | null
  requests?: number
}
export interface Route {
  scope: Scope
  model: string | null
  target?: Target
  enroll: boolean
  activate: boolean
  loaded: boolean
  held: Partial<Record<Deep, boolean>>
  base: Values
  values: Values
  configs: Partial<Record<Deep, Config | null>>
  quotes: Partial<Record<Deep, Quote>>
  price?: Model
  completed: Set<string>
  message: string
  done: boolean
}
export function newRoute(scope: Scope, model: string | null, targets: Target[], enroll = true): Route {
  const target = targets.find(
    (item) =>
      scopeKey(item) === scopeKey(scope) &&
      item.model_name === model &&
      item.kind === (model ? 'model' : 'channel'),
  )
  const base = {
    enabled: target?.enabled ?? false,
    freq: target?.freq ?? 'hour',
    interval_n: target?.interval_n ?? 1,
    offset_minutes:target?.offset_minutes ?? 0,
    at_time: target?.at_time ?? '18:00',
    week_days: target?.week_days ?? '1',
    probe_message: target?.probe_message ?? '',
    quiz: false,
    tier: 'quick',
    quizFreq: 'week',
    pelican: false,
    pelicanFreq: 'week',
    time: '18:00',
    days: '1',
  }
  return {
    scope,
    model,
    target,
    enroll,
    get activate() {
      return !this.base.enabled && this.values.enabled
    },
    loaded: !target || !model,
    base,
    values: { ...base, enabled: enroll || base.enabled },
    configs: {},
    held: {},
    quotes: {},
    completed: new Set(),
    message: '',
    done: false,
  }
}
function url(route: Route, kind: Deep) {
  return `/api/admin/channel-probe/targets/${  encodeURIComponent(route.target!.id)  }/${  kind}`
}
async function state(route: Route, kind: Deep) {
  return (await apiClient.get<{ config: Config | null }>(url(route, kind))).data.config
}
const loadingRoutes = new WeakMap<Route, Promise<void>>()
async function readDeepSettings(route: Route) {
  const results = await Promise.allSettled((['quiz', 'pelican'] as const).map(async kind => {
    if (kind in route.configs) return
    const { data } = await apiClient.get<{ config: Config | null; paused?: boolean; requires_confirmation?: boolean }>(url(route, kind))
    const config = data.config
    if (config === undefined) throw Error('配置响应不完整')
    const values = kind === 'quiz'
      ? { quiz: !!config, tier: String(config?.tier ?? 'quick'), quizFreq: String(config?.freq ?? 'week') }
      : { pelican: !!config, pelicanFreq: String(config?.freq ?? 'week'), time: String(config?.at_time ?? '18:00'), days: String(config?.week_days ?? '1') }
    Object.assign(route.base, values)
    Object.assign(route.values, values)
    route.held[kind] = !!(data.paused || data.requires_confirmation || config?.paused)
    route.configs[kind] = config
  }))
  route.loaded = results.every(result => result.status === 'fulfilled')
  if (!route.loaded) throw Error('深度配置未加载')
}
export async function loadRoute(route: Route) {
  if (route.loaded) return
  const current = loadingRoutes.get(route)
  if (current) return current
  const loading = readDeepSettings(route).finally(() => loadingRoutes.delete(route))
  loadingRoutes.set(route, loading)
  return loading
}
const deepFields: Record<Deep, (keyof Values)[]> = {
  quiz: ['quiz', 'tier', 'quizFreq'],
  pelican: ['pelican', 'pelicanFreq', 'time', 'days'],
}
export function hasChanges(route: Route) {
  return route.enroll || Object.keys(route.base).some(key =>
    route.base[key as keyof Route['base']] !== route.values[key as keyof Route['values']],
  )
}
export function changed(route: Route, kind: Deep) {
  return (
    route.base[kind] !== route.values[kind] ||
    (route.values[kind] && deepFields[kind].some((key) => route.base[key] !== route.values[key]))
  )
}
export function deepSource(route: Route, kind: Deep) {
  const source = route.configs[kind]
  return String((kind === 'quiz' ? source?.follow : source?.source) ?? 'independent')
}

export function followsSchedule(route: Route, kind: Deep) {
  const source = deepSource(route, kind)
  return source === 'channel' || source === 'model'
}

export function assertAdoptedSchedules(route: Route) {
  for (const kind of ['quiz', 'pelican'] as const) {
    if (!followsSchedule(route, kind)) continue
    const current = route.configs[kind]
    const fields = kind === 'quiz'
      ? [['quizFreq', 'freq']]
      : [['pelicanFreq', 'freq'], ['time', 'at_time'], ['days', 'week_days']]
    const changed = fields.some(([valueKey, configKey]) =>
      String(route.values[valueKey as keyof Values]) !== String(current?.[configKey] ?? ''),
    )
    if (changed) throw Error(`${kind === 'quiz' ? '题库' : '鹈鹕'}跟随${deepSource(route, kind) === 'channel' ? '渠道' : '模型'}排程，频率、星期和时间不可单独修改`)
  }
}

function config(route: Route, kind: Deep): Config {
  const v = route.values,
    old = route.configs[kind]
  const draft = kind === 'quiz'
    ? {
        ...old,
        follow: old?.follow ?? 'independent',
        tier: v.tier,
        threshold: old?.threshold ?? 80,
        freq: v.quizFreq,
        week_days: old?.week_days ?? '1',
        at_time: old?.at_time ?? '18:00',
        ids: old?.ids ?? null,
      }
    : {
        source: old?.source ?? 'independent',
        freq: v.pelicanFreq,
        at_time: v.time,
        week_days: v.days,
      }
  return deepConfigForRequest(kind, draft)
}
export function requests(route: Route, kind: Deep) {
  if (
    !route.values.enabled ||
    !route.values[kind] ||
    (route.held[kind] && !changed(route, kind)) ||
    !(changed(route, kind) || route.activate) ||
    route.completed.has(kind)
  )
    return 0
  if (kind === 'pelican') return 1
  return (
    ({ quick: 12, standard: 23, full: 46 } as Record<string, number>)[route.values.tier] ??
    (route.configs.quiz?.ids as unknown[] | undefined)?.length ??
    0
  )
}
async function quote(route: Route, kind: Deep) {
  return (
    await apiClient.post<Quote>(`${url(route, kind)  }/quote`, { config: config(route, kind), intent: 'save' })
  ).data
}
export function connectionRequests(route: Route) {
  return Number(
    !!route.model &&
      route.values.enabled &&
      !route.completed.has('cadence') &&
      !route.completed.has('enroll') &&
      (route.activate ||
        route.values.freq !== route.base.freq ||
        route.values.interval_n !== route.base.interval_n ||
        route.values.probe_message !== route.base.probe_message ||
        route.values.at_time !== route.base.at_time ||
        route.values.week_days !== route.base.week_days),
  )
}
async function catalog(channel: string) {
  const models: Model[] = []
  for (let skip = 0; ; skip += 100) {
    const page = await getProviderModels(channel, { skip, limit: 100 })
    if (!Array.isArray(page)) break
    models.push(...page)
    if (page.length < 100) break
  }
  return models
}
export async function prepare(route: Route, prices = new Map<string, Model[]>()) {
  if (route.model && route.target) await loadRoute(route)
  assertAdoptedSchedules(route)
  if (
    !route.values.enabled &&
    (['quiz', 'pelican'] as const).some((kind) => route.values[kind] && changed(route, kind))
  )
    throw Error('请先启用本路连通检测，再启用深度检验')
  route.quotes = {}
  for (const kind of ['quiz', 'pelican'] as const)
    if (requests(route, kind) && route.target?.enabled) route.quotes[kind] = await quote(route, kind)
  if (
    connectionRequests(route) ||
    (['quiz', 'pelican'] as const).some((kind) => requests(route, kind) && !route.quotes[kind])
  ) {
    const channel = route.scope.channel_id
    if (!prices.has(channel)) prices.set(channel, await catalog(channel).catch(() => []))
    route.price = prices.get(channel)?.find((model) => model.provider_model_name === route.model)
  }
}
export async function saveRoute(route: Route) {
  if (!route.loaded) throw Error('深度配置未加载')
  assertAdoptedSchedules(route)
  const find = async () =>
    (await fetchChannelProbeTargets()).find(
      (t) =>
        scopeKey(t) === scopeKey(route.scope) &&
        t.kind === (route.model ? 'model' : 'channel') &&
        t.model_name === route.model,
    )
  if (route.enroll && route.activate && !route.completed.has('enroll')) {
    const current = await find()
    if (!current?.enabled) {
      const { channel_id, key_id, endpoint_id } = route.scope
      await enrollChannelProbe({ channel_id, key_id, endpoint_id, models: route.model ? [route.model] : [], ...(route.model ? { model_only: true } : {}) })
    }
    route.completed.add('enroll')
    route.target = current?.enabled ? current : undefined
  }
  if (!route.target) route.target = await find()
  if (!route.target) throw Error('未找到已保存路线，请重试读取')
  const fields = ['freq', 'interval_n', 'offset_minutes', 'at_time', 'week_days', 'probe_message', 'enabled'] as const
  const changes = Object.fromEntries(
    fields
      .filter(
        (key) =>
          route.values[key] !== route.base[key] && !(key === 'enabled' && route.enroll && route.activate),
      )
      .map((key) => [key, route.values[key]]),
  )
  if (!route.completed.has('cadence') && Object.keys(changes).length) {
    const current = await find()
    if (!current || fields.some((key) => key in changes && current[key] !== route.values[key]))
      await patchChannelProbeTarget(route.target.id, changes)
    route.completed.add('cadence')
  }
  for (const kind of ['quiz', 'pelican'] as const) {
    if (!changed(route, kind) || route.completed.has(kind)) continue
    const current = await state(route, kind)
    const desired = config(route, kind)
    const keys =
      kind === 'quiz'
        ? ['follow', 'tier', 'threshold', 'freq', 'at_time', 'week_days', 'ids']
        : ['source', 'freq', 'at_time', 'week_days']
    const matches = (left: Config | null | undefined, right: Config | null | undefined) =>
      !!left === !!right && keys.every(key => JSON.stringify(left?.[key] ?? null) === JSON.stringify(right?.[key] ?? null))
    if (!matches(current, route.configs[kind]) && !matches(current, route.values[kind] ? desired : null)) {
      throw Error('原配置已在其他位置更改，请重新打开后核对')
    }
    if (!route.values[kind]) {
      if (current) await apiClient.put(url(route, kind), { disable: true })
      route.configs[kind] = null
    } else if (
      !current ||
      !matches(current,desired)
    ) {
      const approved = route.quotes[kind] ?? (await quote(route, kind))
      const approvedConfig = deepConfigForRequest(kind, approved.config)
      await apiClient.put(
        url(route, kind),
        kind === 'quiz'
          ? { config: approvedConfig, fingerprint: approved.fingerprint }
          : { config: approvedConfig, quote: { ...approved, config: approvedConfig } },
      )
      route.configs[kind] = approved.config
    } else route.configs[kind] = current
    route.completed.add(kind)
  }
  route.base = { ...route.values }
  route.completed.clear()
  route.enroll = false
  route.quotes = {}
  route.done = false
  if (route.target) Object.assign(route.target, {
    enabled: route.values.enabled,
    freq: route.values.freq,
    interval_n: route.values.interval_n,
    offset_minutes: route.values.offset_minutes,
    at_time: route.values.at_time,
    week_days: route.values.week_days,
    probe_message: route.values.probe_message,
  })
  route.message = '已保存'
}
