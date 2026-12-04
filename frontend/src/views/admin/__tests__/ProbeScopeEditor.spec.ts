import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import ProbeScopeEditor from '../ProbeScopeEditor.vue'
import ChannelProbeCards from '../ChannelProbeCards.vue'
import type { ChannelProbeCandidate, ChannelProbeTargetView as Target } from '@/api/channel-probe'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() }))
vi.mock('@/api/client', () => ({ default: http }))

const primary = {
  channel_id: 'channel', channel_name: '渠道', key_id: 'primary', endpoint_id: 'chat',
  label: '主密钥 · Chat', models: [],
}
const backup = { ...primary, key_id: 'backup', label: '备用 · Chat', models: ['m1', 'm2'] }
const candidates: ChannelProbeCandidate[] = [primary, backup]

function stored(model: string | null, keyId = 'primary', interval_n = 1): Target {
  const scope = keyId === 'backup' ? backup : primary
  return {
    ...scope,
    id: `${keyId}-chat-${model ?? 'channel'}`,
    model_name: model,
    kind: model ? 'model' : 'channel',
    enabled: true,
    freq: 'hour',
    interval_n,
    offset_minutes: 0,
    at_time: '18:00',
    week_days: '1',
    probe_message: '',
    history: [],
    last_status: null,
  } as unknown as Target
}

let app: App
let root: HTMLElement
let state: ReturnType<typeof makeState>
function makeState() {
  return reactive({
    open: true,
    targets: [stored(null)] as Target[],
    allTargets: [stored(null)] as Target[],
  })
}
async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
  await nextTick()
}
function dialog() {
  const node = document.querySelector<HTMLElement>('[role=dialog]')
  expect(node).toBeTruthy()
  return node!
}
function button(label: string) {
  const node = [...dialog().querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  expect(node, label).toBeTruthy()
  return node as HTMLButtonElement
}
async function click(label: string) {
  button(label).click()
  await flush()
}
async function selectAddition(label: string) {
  const select = dialog().querySelectorAll<HTMLSelectElement>('select')[1]
  const option = [...select.options].find(item => item.textContent?.includes(label))
  expect(option, label).toBeTruthy()
  select.value = option!.value
  select.dispatchEvent(new Event('change'))
  await flush()
  await click('加入草稿')
}
async function selectRoute(label: string) {
  const select = dialog().querySelector<HTMLSelectElement>('select')!
  const option = [...select.options].find(item => item.textContent?.includes(label))
  expect(option, label).toBeTruthy()
  select.value = option!.value
  select.dispatchEvent(new Event('change'))
  await flush()
}
function reviewCard() {
  const card = dialog().querySelector<HTMLElement>('.review-card')
  expect(card).toBeTruthy()
  return card!
}
function intervalInput() {
  const label = [...dialog().querySelectorAll('label')].find(item => item.textContent?.includes('连通检测间隔'))
  expect(label).toBeTruthy()
  return label!.querySelector<HTMLInputElement>('input[type=number]')!
}
async function setIntervalDraft(value: number) {
  const input = intervalInput()
  input.value = String(value)
  input.dispatchEvent(new Event('input'))
  await flush()
}
async function mount(width = 1440) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.dispatchEvent(new Event('resize'))
  root = document.createElement('div')
  document.body.append(root)
  app = createApp({
    render: () => h(ProbeScopeEditor, {
      open: state.open,
      targets: state.targets,
      allTargets: state.allTargets,
      'onUpdate:open': (value: boolean) => { state.open = value },
      onClose: () => {},
      onSaved: () => {},
    }),
  })
  app.mount(root)
  await flush()
}
function persist(model: string, interval_n: number) {
  const existing = state.targets.find(target => target.model_name === model && target.key_id === 'backup')
  if (existing) {
    existing.interval_n = interval_n
    return existing
  }
  const target = stored(model, 'backup', interval_n)
  state.targets.push(target)
  state.allTargets = [...state.targets]
  return target
}

beforeEach(() => {
  vi.resetAllMocks()
  state = makeState()
  http.get.mockImplementation(async (url: string) => {
    if (url.endsWith('/candidates')) return { data: { candidates } }
    if (url.endsWith('/targets')) return { data: { targets: state.targets } }
    if (url.endsWith('/quiz') || url.endsWith('/pelican')) return { data: { config: null } }
    if (url.includes('/models')) return { data: [
      { provider_model_name: 'm1', effective_price_per_request: 0.1 },
      { provider_model_name: 'm2', effective_price_per_request: 0.2 },
    ] }
    return { data: { targets: state.targets } }
  })
  http.patch.mockImplementation(async (url: string, patch: Record<string, unknown>) => {
    const target = state.targets.find(item => url.endsWith(`/targets/${item.id}`))
    if (!target) throw Error(`missing target ${url}`)
    Object.assign(target, patch)
    return { data: target }
  })
})
afterEach(() => {
  app?.unmount()
  root?.remove()
  document.querySelectorAll<HTMLElement>('[role=dialog]').forEach(node => node.remove())
  vi.clearAllMocks()
})

describe('scope editor partial-save recovery', () => {
  it.each([1440, 390])('keeps the failed draft at %ipx and retries only the failed route', async width => {
    let loseBackupResponse = true
    http.post.mockImplementation(async (url: string, body: { models?: string[] }) => {
      if (!url.endsWith('/enroll')) return { data: {} }
      for (const model of body.models ?? []) {
        persist(model, 1)
        if (model === 'm2' && loseBackupResponse) {
          loseBackupResponse = false
          throw Error('503 Bad Gateway')
        }
      }
      return { data: {} }
    })
    await mount(width)
    await selectAddition('备用 / Chat / m1')
    await setIntervalDraft(6)
    await selectAddition('备用 / Chat / m2')
    await setIntervalDraft(7)
    await click('保存更改')
    await click('确认费用并保存')

    expect(dialog().textContent).toContain('保存失败')
    expect(button('重试失败路线').disabled).toBe(false)
    expect(http.post.mock.calls.filter(([url]) => url.endsWith('/enroll'))).toHaveLength(2)
    expect(http.patch).toHaveBeenCalledTimes(1)

    await click('取消 / 关闭')
    expect(dialog().textContent).toContain('还有路线未保存成功')
    await click('关闭并保留')
    expect(state.open).toBe(false)
    state.open = true
    await flush()

    expect(intervalInput().value).toBe('7')
    expect(button('重试失败路线').disabled).toBe(false)
    await selectRoute('备用 / Chat / m1')
    await setIntervalDraft(9)
    await click('重试失败路线')
    expect(reviewCard().textContent).toContain('连通 1 次/轮')
    expect(reviewCard().textContent).toContain('备用 / Chat / m2')
    expect(reviewCard().textContent).not.toContain('备用 / Chat / m1')
    expect(reviewCard().textContent).toContain('预计每轮 $0.200000')
    expect(reviewCard().textContent).not.toContain('$0.300000')
    await click('确认费用并保存')

    expect(http.post.mock.calls.filter(([url]) => url.endsWith('/enroll'))).toHaveLength(2)
    expect(http.patch.mock.calls.map(([url, patch]) => [url, patch])).toEqual([
      ['/api/admin/channel-probe/targets/backup-chat-m1', { interval_n: 6 }],
      ['/api/admin/channel-probe/targets/backup-chat-m2', { interval_n: 7 }],
    ])
    expect([...dialog().querySelectorAll('button')].some(item => item.textContent?.trim() === '重试失败路线')).toBe(false)
    await selectRoute('备用 / Chat / m1')
    expect(intervalInput().value).toBe('9')
    await click('保存更改')
    expect(reviewCard().textContent).toContain('连通 1 次/轮')
    expect(reviewCard().textContent).toContain('备用 / Chat / m1')
    expect(reviewCard().textContent).not.toContain('备用 / Chat / m2')
    expect(reviewCard().textContent).toContain('预计每轮 $0.100000')
    await click('确认费用并保存')
    expect(http.patch.mock.calls.map(([url, patch]) => [url, patch])).toEqual([
      ['/api/admin/channel-probe/targets/backup-chat-m1', { interval_n: 6 }],
      ['/api/admin/channel-probe/targets/backup-chat-m2', { interval_n: 7 }],
      ['/api/admin/channel-probe/targets/backup-chat-m1', { interval_n: 9 }],
    ])
  })

  it('retries a pre-write 503 after close and reopen without losing interval 6', async () => {
    let first = true
    http.post.mockImplementation(async (url: string, body: { models?: string[] }) => {
      if (url.endsWith('/enroll')) {
        if (first) {
          first = false
          throw Error('503 Bad Gateway')
        }
        for (const model of body.models ?? []) persist(model, 1)
      }
      return { data: {} }
    })
    await mount()
    await selectAddition('备用 / Chat / m1')
    await setIntervalDraft(6)
    await click('保存更改')
    await click('确认费用并保存')
    expect(dialog().textContent).toContain('保存失败')
    expect(state.targets.some(target => target.model_name === 'm1')).toBe(false)

    await click('取消 / 关闭')
    await click('关闭并保留')
    state.open = true
    await flush()
    expect(intervalInput().value).toBe('6')
    await click('重试失败路线')
    await click('确认费用并保存')

    expect(http.post.mock.calls.filter(([url]) => url.endsWith('/enroll'))).toHaveLength(2)
    expect(http.patch).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/backup-chat-m1', { interval_n: 6 })
    expect([...dialog().querySelectorAll('button')].some(item => item.textContent?.trim() === '重试失败路线')).toBe(false)
  })

  it('does not repeat enroll or cadence writes when the cadence response is lost', async () => {
    let loseCadenceResponse = true
    http.post.mockImplementation(async (url: string, body: { models?: string[] }) => {
      if (url.endsWith('/enroll')) for (const model of body.models ?? []) persist(model, 1)
      return { data: {} }
    })
    http.patch.mockImplementation(async (url: string, patch: Record<string, unknown>) => {
      const target = state.targets.find(item => url.endsWith(`/targets/${item.id}`))!
      Object.assign(target, patch)
      if (loseCadenceResponse) {
        loseCadenceResponse = false
        throw Error('503 Bad Gateway')
      }
      return { data: target }
    })
    await mount()
    await selectAddition('备用 / Chat / m1')
    await setIntervalDraft(6)
    await click('保存更改')
    await click('确认费用并保存')
    expect(dialog().textContent).toContain('保存失败')
    expect(state.targets.find(target => target.model_name === 'm1')?.interval_n).toBe(6)

    await click('取消 / 关闭')
    await click('关闭并保留')
    state.open = true
    await flush()
    expect(intervalInput().value).toBe('6')
    await click('重试失败路线')
    await click('确认费用并保存')

    expect(http.post.mock.calls.filter(([url]) => url.endsWith('/enroll'))).toHaveLength(1)
    expect(http.patch).toHaveBeenCalledTimes(1)
    expect([...dialog().querySelectorAll('button')].some(item => item.textContent?.trim() === '重试失败路线')).toBe(false)
  })

  it('keeps the retry affordance when the cards host closes and reopens the editor', async () => {
    let loseResponse = true
    http.post.mockImplementation(async (url: string, body: { models?: string[] }) => {
      if (url.endsWith('/enroll')) {
        for (const model of body.models ?? []) {
          persist(model, 1)
          if (loseResponse) {
            loseResponse = false
            throw Error('503 Bad Gateway')
          }
        }
      }
      return { data: {} }
    })
    root = document.createElement('div')
    document.body.append(root)
    app = createApp({
      render: () => h(ChannelProbeCards, {
        targets: state.targets,
        runningIds: new Set<string>(),
        candidates,
        now: 1000,
        onSaved: () => {},
      }),
    })
    app.mount(root)
    await flush()
    const openEditor = async () => {
      const edit = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === '编辑检测范围')
      expect(edit).toBeTruthy()
      edit!.click()
      await flush()
    }
    await openEditor()
    await selectAddition('备用 / Chat / m1')
    await setIntervalDraft(6)
    await click('保存更改')
    await click('确认费用并保存')
    expect(button('重试失败路线').disabled).toBe(false)
    await click('取消 / 关闭')
    await click('关闭并保留')
    await new Promise(resolve => setTimeout(resolve, 250))
    await nextTick()
    expect(document.querySelector('[role=dialog]')).toBeNull()

    await openEditor()
    expect(intervalInput().value).toBe('6')
    expect(button('重试失败路线').disabled).toBe(false)
  })
})
