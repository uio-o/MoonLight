import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import ChannelProbeEnrollDialog from '../ChannelProbeEnrollDialog.vue'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/api/client', () => ({ default: http }))

const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useConfirm', () => ({ useConfirm: () => ({ confirm: confirmMock }) }))

const base = '/api/admin/channel-probe'
const alpha = {
  channel_id: 'ch-1', channel_name: 'Alpha', key_id: 'key-a', label: 'Primary',
  endpoint_id: 'ep-a', models: ['shared', 'alpha-only', 'unused'],
}
const beta = {
  ...alpha, key_id: 'key-b', label: 'Secondary', endpoint_id: 'ep-b',
  models: ['shared', 'beta-only'],
}
const candidates = { data: { candidates: [alpha, beta] } }
const success = { status: 204, data: undefined }
const onSaved = vi.fn()
const onClose = vi.fn()
let app: App
let root: HTMLElement

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}
async function mount(targets = [
  { ...alpha, kind: 'model' as const, model_name: 'hy4-preview', enabled: true },
  { ...alpha, kind: 'model' as const, model_name: 'paused', enabled: false },
]) {
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(ChannelProbeEnrollDialog, { onSaved, onClose, targets })
  app.mount(root)
  await flush()
}
function button(text: string) {
  const found = [...document.querySelectorAll('button')].find(el => el.textContent?.includes(text))
  if (!found) throw new Error(`Missing button '${text}' in ${document.body.textContent}`)
  return found
}
async function click(text: string) {
  button(text).click()
  await flush()
}
function checkbox(model: string) {
  const input = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
    .find(el => [...el.labels ?? []].some(label => label.textContent?.trim() === model))
  if (!input) throw new Error(`Missing checkbox for ${model}`)
  return input
}
function payload(candidate: typeof alpha, models: string[]) {
  return { channel_id: candidate.channel_id, key_id: candidate.key_id, endpoint_id: candidate.endpoint_id, models }
}

beforeEach(() => {
  vi.resetAllMocks()
  confirmMock.mockResolvedValue(true)
  http.get.mockResolvedValue(candidates)
  http.post.mockResolvedValue(success)
})
afterEach(() => {
  app?.unmount()
  root?.remove()
})

describe('ChannelProbeEnrollDialog', () => {
  it.each([
    { models: ['hy4-preview'], count: 0 },
    { models: ['hy4-preview', 'new'], count: 1 },
    { models: ['hy4-preview', 'paused'], count: 1 },
  ])('confirms only newly activated models for $models', async ({ models, count }) => {
    http.get.mockResolvedValue({ data: { candidates: [{ ...alpha, models }] } })
    await mount()
    await click(alpha.label)
    for (const model of models) checkbox(model).click()
    await click('保存')
    expect(confirmMock).toHaveBeenCalledTimes(count)
    if (count) expect(confirmMock.mock.calls[0][0].title).toContain('1 个模型')
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`${base}/enroll`, payload(alpha, models))
  })
  it('filters candidate scopes and enrolls the channel without selecting any model', async () => {
    await mount()
    expect(http.get).toHaveBeenCalledWith(`${base}/candidates`)
    const search = document.querySelector<HTMLInputElement>('input:not([type=checkbox])')!
    search.value = beta.label
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(document.body.textContent).not.toContain(alpha.label)
    await click(beta.label)
    expect(checkbox('beta-only').checked).toBe(false)
    await click('保存')
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`${base}/enroll`, payload(beta, []))
    expect(confirmMock).not.toHaveBeenCalled()
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('requires upstream cost confirmation before enrolling a model', async () => {
    await mount()
    await click(alpha.label)
    checkbox('shared').click()
    confirmMock.mockResolvedValueOnce(false)
    await click('保存')
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining('1 个模型'),
      message: expect.stringContaining('可能产生上游费用'),
      confirmText: '确认启用',
    }))
    expect(http.post).not.toHaveBeenCalled()
    await click('保存')
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`${base}/enroll`, payload(alpha, ['shared']))
  })

  it('clears selected models when switching key and endpoint under the same channel', async () => {
    await mount()
    await click(alpha.label)
    checkbox('shared').click()
    checkbox('alpha-only').click()
    await click('上一步')
    await click(beta.label)
    expect(checkbox('shared').checked).toBe(false)
    expect(document.body.textContent).not.toContain('alpha-only')
    checkbox('beta-only').click()
    await click('保存')
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`${base}/enroll`, payload(beta, ['beta-only']))
  })

  it('recovers from a candidate load error inline and cancels without saving', async () => {
    http.get.mockRejectedValueOnce(new Error('candidate list unavailable'))
    await mount()
    expect(document.body.textContent).toContain('candidate list unavailable')
    await click('重试')
    expect(http.get).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).not.toContain('candidate list unavailable')
    await click(alpha.label)
    await click('取消')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onSaved).not.toHaveBeenCalled()
    expect(http.post).not.toHaveBeenCalled()
  })

  it('retains selected models after a save error and coalesces rapid retry clicks', async () => {
    http.post.mockRejectedValueOnce(new Error('save unavailable'))
    let finish!: (value: typeof success) => void
    http.post.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await mount()
    await click(alpha.label)
    checkbox('shared').click()
    checkbox('alpha-only').click()
    await click('保存')
    expect(document.body.textContent).toContain('save unavailable')
    expect(checkbox('shared').checked).toBe(true)
    expect(checkbox('alpha-only').checked).toBe(true)
    expect(onSaved).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const retry = button('保存')
    retry.click()
    retry.click()
    await flush()
    const expected = [`${base}/enroll`, payload(alpha, ['shared', 'alpha-only'])]
    expect(http.post.mock.calls).toEqual([expected, expected])
    expect(onSaved).not.toHaveBeenCalled()
    finish(success)
    await flush()
    expect(onSaved).toHaveBeenCalledTimes(1)
  })
})
