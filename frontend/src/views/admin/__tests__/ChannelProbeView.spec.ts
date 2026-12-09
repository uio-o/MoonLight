import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import ChannelProbeView from '../ChannelProbeView.vue'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/api/client', () => ({ default: http }))
vi.mock('@/composables/useConfirm', () => ({ useConfirm: () => ({ confirm: confirmMock }) }))
const channel = {
  id: 'channel', kind: 'channel', channel_id: 'workbuddy', channel_name: 'Workbuddy',
  key_id: 'key', endpoint_id: 'endpoint', enabled: true, freq: 'hour', interval_n: 1,
  at_time: '12:00', week_days: '1', offset_minutes: 0, probe_message: '',
  cadence_text: '每小时', last_status: null, history: [], next_due_in_seconds: 300,
}
const model = { ...channel, kind: 'model', id: 'model', model_name: 'hy4-preview' }
const totals = { channel_total: 1, channel_ok: 0, channel_warn: 0, channel_bad: 0, model_total: 1, model_unknown: 1 }
let app: App
let root: HTMLElement
async function flush() { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
beforeEach(() => { confirmMock.mockResolvedValue(true) })
afterEach(() => { app?.unmount(); root?.remove(); vi.clearAllMocks() })
async function mount(targets: unknown[]) {
  http.get.mockResolvedValue({ data: { generated_at_unix_secs: 1000, targets, totals, notes: [], config: null } })
  root = document.createElement('div')
  document.body.append(root)
  app = createApp(ChannelProbeView)
  app.mount(root)
  await flush()
}
function modelDrawer() {
  return document.querySelector<HTMLElement>('.model-detail[role="dialog"]')!
}
async function click(selector: string, container: ParentNode = root) {
  const el = container.querySelector<HTMLButtonElement>(selector)
  expect(el, selector).toBeTruthy()
  el!.click(); await flush()
}
function rowTitles(name: string) {
  const row = [...root.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes(name))
  return [...row!.querySelectorAll('button[aria-label][title].h-4')].map(cell => cell.getAttribute('title'))
}
describe('channel probe dashboard', () => {
  it('keeps the paused interval draft through a partial read failure and patches only that field', async () => {
    const paused = { ...model, interval_n: 8, enabled: false }
    const targets = [paused, { ...channel, model_name: null }]
    await mount(targets)
    let interrupt = true
    const quiz = { ids: ['q1'], threshold: 85, follow: 'model', freq: 'day', tier: 'custom' }
    http.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/candidates')) return { data: { candidates: [] } }
      if (url.endsWith('/quiz')) return { data: { config: quiz } }
      if (url.endsWith('/pelican')) {
        if (interrupt) { interrupt = false; throw Error('fixture read failed') }
        return { data: { config: { source: 'channel', freq: 'week', at_time: '09:30', week_days: '2', paused: false } } }
      }
      return { data: { targets, totals, notes: [], generated_at_unix_secs: 1000 } }
    })
    const press = async (label: string) => {
      const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
      expect(button, label).toBeTruthy()
      button!.click()
      await flush()
    }
    await press('编辑检测范围')
    const dialog = document.querySelector('[role=dialog]') as HTMLElement
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute('aria-label')).toBe('编辑检测范围')
    expect(dialog.textContent).toContain('Workbuddy')
    expect(dialog.textContent).toContain('hy4-preview')
    expect(dialog.querySelectorAll('[role=dialog]')).toHaveLength(0)
    expect(root.querySelector('.scope-panel')).toBeNull()
    const pressIn = async (label: string) => {
      const button = [...dialog.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
      expect(button, label).toBeTruthy()
      button!.click(); await flush()
    }
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('鹈鹕未加载')
    const interval = dialog.querySelector<HTMLInputElement>('.scope-panel input[type=number]')!
    interval.value = '4'
    interval.dispatchEvent(new Event('input'))
    await flush()
    const saveButton = [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === '保存更改')
    expect(saveButton?.disabled).toBe(true)
    expect(http.patch).not.toHaveBeenCalled()
    await pressIn('重试读取')
    expect(dialog.querySelector<HTMLInputElement>('.scope-panel input[type=number]')?.value).toBe('4')
    http.patch.mockResolvedValue({ data: { ...paused, interval_n: 4 } })
    await pressIn('保存更改')
    expect(http.patch).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/model', { interval_n: 4 })
    expect(http.put).not.toHaveBeenCalled()
    expect(http.post).not.toHaveBeenCalled()
    expect(http.get.mock.calls.filter(([url]) => url.endsWith('/quiz'))).toHaveLength(1)
    expect(dialog.textContent).toContain('题库跟随模型连通排程')
    expect(dialog.textContent).toContain('鹈鹕跟随渠道连通排程')
    expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="题库间隔"]')?.disabled).toBe(true)
    expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="鹈鹕周期"]')?.disabled).toBe(true)
    expect(dialog.querySelector<HTMLInputElement>('input[type=time]:last-of-type')?.disabled).toBe(true)
    interval.value = '5'
    interval.dispatchEvent(new Event('input'))
    await flush()
    const secondSave = [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === '保存更改') as HTMLButtonElement
    expect(secondSave.disabled).toBe(false)
    await pressIn('取消 / 关闭')
    expect(dialog.textContent).toContain('有未保存的更改')
    await pressIn('继续编辑')
    await pressIn('保存更改')
    expect(http.patch).toHaveBeenLastCalledWith('/api/admin/channel-probe/targets/model', { interval_n: 5 })
    await pressIn('取消 / 关闭')
    await flush()
    expect(root.querySelector('[role=dialog]')).toBeNull()
  })
  it('allows closing a fee preview with a warning and locks only while writing', async () => {
    const active = { ...model, interval_n: 1, enabled: true }
    await mount([active, { ...channel, model_name: null }])
    http.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/candidates')) return { data: { candidates: [] } }
      if (url.endsWith('/models')) return { data: [] }
      return { data: { targets: [active, { ...channel, model_name: null }], totals, notes: [], config: null, generated_at_unix_secs: 1000 } }
    })
    const press = async (label: string) => {
      const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
      expect(button, label).toBeTruthy()
      button!.click(); await flush()
    }
    await press('编辑检测范围')
    const dialog = document.querySelector('[role=dialog]') as HTMLElement
    await press('暂停路线')
    await press('保存更改')
    expect(dialog.textContent).toContain('确认上游请求与费用')
    const backdrop = document.querySelector('[data-dialog-backdrop]') as HTMLElement
    expect(backdrop).toBeTruthy()
    backdrop.click(); await flush()
    expect(dialog.isConnected).toBe(true)
    expect(dialog.textContent).toContain('有未保存的更改')
    await press('继续编辑')
    await press('保存更改')
    expect(dialog.textContent).toContain('返回编辑')
    await press('返回编辑')
    let finish: ((value: unknown) => void) | undefined
    http.patch.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await press('保存更改')
    await press('确认费用并保存')
    expect(http.patch).toHaveBeenCalledOnce()
    expect(([...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === '取消 / 关闭') as HTMLButtonElement).disabled).toBe(true)
    backdrop.click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flush()
    expect(dialog.isConnected).toBe(true)
    finish?.({ data: { ...active, enabled: false } }); await flush(); await flush()
    const close = [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === '取消 / 关闭') as HTMLButtonElement
    expect(close.disabled).toBe(false)
    close.click(); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
  it('preserves an unsaved interval across disclosure toggles without contacting the gateway', async () => {
    await mount([channel,model])
    await click('.ch-summary')
    const toggle = root.querySelector<HTMLButtonElement>('.settings-button')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await click('.settings-button')
    const interval = root.querySelector<HTMLInputElement>('.inline-settings input[type=number]')!
    interval.value = '7'
    interval.dispatchEvent(new Event('input'))
    const calls = [http.get,http.post,http.put,http.patch].map(mock => mock.mock.calls.length)
    toggle.focus(); toggle.blur()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await click('.settings-button')
    expect(root.querySelector('.inline-settings')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await click('.settings-button')
    expect(root.querySelector<HTMLInputElement>('.inline-settings input[type=number]')?.value).toBe('7')
    expect([http.get,http.post,http.put,http.patch].map(mock => mock.mock.calls.length)).toEqual(calls)
  })
  it.each([['ok', 'bad'], ['bad', 'ok'], ['unknown', 'bad']])('keeps channel status %s separate from model status %s', async (channelStatus, modelStatus) => {
    await mount([{ ...channel, last_status: channelStatus === 'unknown' ? null : channelStatus }, { ...model, last_status: modelStatus }])
    await click('.ch-summary')
    expect(root.querySelector('.ch-summary .dot')?.classList.contains(channelStatus)).toBe(true)
    expect(root.querySelector('.model-summary .dot')?.classList.contains(modelStatus)).toBe(true)
  })
  it('switches the preview without opening the detail drawer or inline editor', async () => {
    const routes = [
      { key: 'primary', endpoint: 'chat', reason: '无法构造上游请求地址', cadence: '每小时' },
      { key: 'primary', endpoint: 'responses', reason: '端点格式暂不支持一句话探针', cadence: '每2小时' },
      { key: 'backup', endpoint: 'chat', reason: '模型探针缺少模型名', cadence: '每3小时' },
    ]
    await mount([channel, ...routes.map((route,index) => ({ ...model, id: `model-${index}`, key_id:route.key, endpoint_id:route.endpoint, cadence_text:route.cadence, history:[{status:'skip', at_unix_secs:100+index, reason:route.reason}] }))])
    await click('.ch-summary')
    expect(root.querySelectorAll('article.model')).toHaveLength(1)
    for (const [index,route] of routes.entries()) {
      const tags=root.querySelectorAll<HTMLButtonElement>('.model .tag')
      tags[index].click(); await flush()
      expect(tags[index].getAttribute('aria-pressed')).toBe('true')
      expect(root.querySelectorAll('.model .tag[aria-pressed=true]')).toHaveLength(1)
      const history=root.querySelector('.model .history')!
      expect(history.textContent).toContain(route.cadence)
      expect(history.querySelector('.strip-cell')?.getAttribute('aria-label')).toContain(route.reason)
      expect(document.querySelector('.model-detail, .inline-settings')).toBeNull()
    }
    await click('.settings-button')
    const editor=root.querySelector('.model .inline-settings')!
    for(const field of ['连通检测间隔','题库检验','鹈鹕检验']) expect(editor.textContent).toContain(field)
    expect(document.querySelector('[role=dialog],dialog[open]')).toBeNull()
  })
  it('keeps expired scores visible and rescores a failed run by its ID', async () => {
    await mount([model, channel])
    await click('.ch-summary')
    await click('.model-summary')
    const dialog = modelDrawer()
    const button = (label: string) => [...dialog.querySelectorAll('button')].find(node => node.textContent?.trim() === label)
    const failed = { id: 'failed', created_at_unix_secs: Math.floor(Date.now() / 1000), reason: '未评分', detail_json: { has_artwork: true, scoring_failed: true } }
    const expired = { id: 'expired', created_at_unix_secs: 1, reason: '覆盖 1/6', detail_json: { artwork_expired: true, scores: [2], evidence: ['原有依据'] } }
    http.get.mockResolvedValueOnce({ data: { runs: [failed, expired] } })
    button('鹈鹕作品历史')!.click()
    await flush()
    expect(dialog.textContent).toContain('原作已到期清理')
    expect(dialog.textContent).toContain('原有依据')
    http.post.mockResolvedValueOnce({ data: { ...failed, reason: '评分已更新', detail_json: { has_artwork: true, scores: [1] } } })
    button('重新评分')!.click()
    await flush()
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/runs/failed/rescore')
    expect(dialog.textContent).toContain('评分已更新')
    expect(button('重新评分')).toBeUndefined()
  })
  it('cancels the cost confirmation without enabling or dispatching the selected model', async () => {
    await mount([model,channel])
    await click('.ch-summary')
    await click('.model-summary')
    const dialog = modelDrawer()
    const button=(label:string)=>[...dialog.querySelectorAll('button')].find(b=>b.textContent?.trim()===label)!
    const target={ model:'hy4-preview',channel:'workbuddy',key:'key',endpoint:'endpoint',config:null,enabled:true }
    http.get.mockResolvedValueOnce({data:target})
    button('鹈鹕检验设置').click()
    await flush()
    http.post.mockResolvedValueOnce({data:{target,frequency:'每周一 18:00',monthly_runs:4.348,unit_usd:null,monthly_usd:null,input_token_budget:300,output_token_budget:4096}})
    button('核对排程与费用').click()
    await flush()
    expect(dialog.textContent).toContain('workbuddy / endpoint / key / hy4-preview')
    expect(dialog.textContent).toContain('4.35 次')
    expect(dialog.textContent).toContain('暂无法估算')
    button('取消').click()
    await flush()
    expect(http.put).not.toHaveBeenCalled()
    expect(http.post.mock.calls.map(([url])=>url)).toEqual(['/api/admin/channel-probe/targets/model/pelican/quote'])
  })
  it('fetches the selected artwork only when opened from model history', async () => {
    await mount([model, channel])
    await click('.ch-summary')
    await click('.model-summary')
    const dialog = modelDrawer()
    const button = (label: string) => [...dialog.querySelectorAll('button')].find(node => node.textContent?.trim() === label)!
    expect(http.get.mock.calls.some(([url]) => url.includes('/runs'))).toBe(false)
    http.get.mockResolvedValueOnce({ data: { runs: [{ id: 'run-123', created_at_unix_secs: Math.floor(Date.now() / 1000), detail_json: { has_artwork: true } }] } })
    button('鹈鹕作品历史').click()
    await flush()
    expect(http.get).toHaveBeenLastCalledWith('/api/admin/channel-probe/runs', { params: { target_id: 'model', kind: 'pelican', limit: '30' } })
    expect(dialog.querySelector('img')).toBeNull()
    http.get.mockResolvedValueOnce({ data: { svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' } })
    button('查看作品').click()
    await flush()
    expect(http.get).toHaveBeenLastCalledWith('/api/admin/channel-probe/runs/run-123/artwork')
    expect(http.post).not.toHaveBeenCalled()
  })
  it.each(['ascending', 'descending'])('pairs latest status and reason for %s history', async order => {
    const history = [
      { at_unix_secs: 100, status: 'skip', reason: '模型探针缺少模型名' },
      { at_unix_secs: 200, status: 'skip', reason: '无法构造上游请求地址' },
    ]
    if (order === 'descending') history.reverse()
    await mount([{ ...model, last_status: 'bad', last_reason: '旧诊断', last_run_at_unix_secs: 90, history }, channel])
    await click('.ch-summary')
    expect(root.querySelector('.model .tag')?.textContent).toContain('endpoint · 跳过·未发起推理')
    expect(root.querySelector('.model .history')?.textContent).toContain('跳过·未发起推理 · 无法构造上游请求地址')
    await click('.head-actions [aria-pressed]')
    const row = [...root.querySelectorAll('tbody tr')].find(row => row.textContent?.includes('hy4-preview'))!
    expect(row.textContent).toContain('跳过·未发起推理')
    expect(row.textContent).toContain('无法构造上游请求地址')
    expect(row.textContent).not.toContain('旧诊断')
  })
  it('reads individual reasons across a full model strip with legacy cells', async () => {
    const history = Array.from({ length: 30 }, (_, index) => ({
      status: 'skip', at_unix_secs: 100 - index, ...(index === 0 ? { reason: '模型探针缺少模型名' } : {}),
    }))
    await mount([{ ...model, history, last_status: 'skip' }, channel])
    await click('.ch-summary')
    expect(root.textContent).toContain('最近30次检查未发起推理')
    const buttons = root.querySelectorAll<HTMLButtonElement>('.model .strip button')
    expect(buttons).toHaveLength(30)
    buttons[0].focus()
    await flush()
    expect(root.querySelector('.model [role=status]')?.textContent).toContain('跳过·未发起推理 · 未记录原因')
    buttons[29].click()
    await flush()
    expect(root.querySelector('.model [role=status]')?.textContent).toContain('模型探针缺少模型名')
    await click('.model-summary')
    await click('.recent summary', modelDrawer())
    const rows = modelDrawer().querySelectorAll('.recent tbody tr')
    expect(rows).toHaveLength(30)
    expect(rows[0].textContent).toContain('模型探针缺少模型名')
    expect(rows[29].textContent).toContain('未记录原因')
  })
  it.each([['bad', true], ['warn', false], ['ok', false]])('summarizes a model with %s history', async (status, showHint) => {
    const history = ['skip', 'bad', status].map((value, index) => ({ status: value, at_unix_secs: index }))
    await mount([{ ...model, history }, channel])
    await click('.ch-summary')
    expect(root.textContent?.includes('最近30次检查暂无推理结果')).toBe(showHint)
  })
  it('keeps unmeasured targets pending and runs only the selected model', async () => {
    await mount([model, channel])
    expect(root.querySelector('.hero-fig')?.textContent?.trim()).toBe('')
    expect(root.querySelectorAll('.ch-summary')).toHaveLength(1)
    await click('.ch-summary')
    await click('.model-summary')
    expect(modelDrawer().textContent).toContain('题库检验')
    http.post.mockResolvedValue({ data: { status: 'ok' } })
    await click('.actions button', modelDrawer())
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/model/run')
  })
  it('uses observed channel history and preserves access to the target table', async () => {
    await mount([{ ...channel, history: ['ok', 'bad', 'skip'].map(status => ({ status, at_unix_secs: 100 })) }, model])
    expect(root.querySelector('.hero-fig')?.textContent).toBe('50.0%')
    await click('.head-actions [aria-pressed]')
    expect(root.querySelector('table')?.textContent).toContain('hy4-preview')
  })
  it('shows every history cell its own skip reason', async () => {
    const cells = [
      { status: 'ok', at_unix_secs: 300, reason: null },
      { status: 'skip', at_unix_secs: 200, reason: '上游鉴权不可用，可能是 OAuth 授权已过期' },
      { status: 'skip', at_unix_secs: 100, reason: '端点格式暂不支持一句话探针' },
      { status: 'skip', at_unix_secs: 50, reason: null },
    ]
    await mount([{ ...model, history: cells }, channel])
    await click('.head-actions [aria-pressed]')
    const titles = rowTitles('hy4-preview')
    expect(titles).toHaveLength(cells.length)
    expect(titles[1]).toContain('跳过·未发起推理 · 上游鉴权不可用，可能是 OAuth 授权已过期')
    expect(titles[2]).toContain('跳过·未发起推理 · 端点格式暂不支持一句话探针')
    expect(titles[3]).toContain('跳过·未发起推理 · 未记录原因')
    expect(titles[0]).toContain('正常')
    expect(titles[0]).not.toContain('跳过')
  })
  it('runs a model check on demand without an extra prompt', async () => {
    await mount([model, channel])
    http.post.mockResolvedValue({ data: { status: 'ok' } })
    await click('.ch-summary')
    await click('.model-summary')
    await click('.actions button', modelDrawer())
    expect(confirmMock).not.toHaveBeenCalled()
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/model/run')
  })
  it('keeps a fresh baseline after an inline save and preserves later drafts across disclosure toggles', async () => {
    await mount([model, channel])
    await click('.ch-summary')
    await click('.settings-button')
    http.patch.mockImplementation(async (_url, patch) => ({ data: { ...model, ...patch } }))
    const interval = () => root.querySelector<HTMLInputElement>('.inline-settings input[type=number]')!
    interval().value = '7'
    interval().dispatchEvent(new Event('input'))
    await flush()
    await click('.inline-settings .save-area button')
    expect(root.querySelector('.inline-settings')?.textContent).toContain('确认上游请求与费用')
    await click('.inline-settings .review-card button')
    expect(http.patch).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/model', { interval_n: 7 })
    interval().value = '8'
    interval().dispatchEvent(new Event('input'))
    await flush()
    await click('.settings-button')
    await click('.settings-button')
    expect(interval().value).toBe('8')
    expect((root.querySelector('.inline-settings .save-area button') as HTMLButtonElement).disabled).toBe(false)
    await click('.inline-settings .save-area button')
    await click('.inline-settings .review-card button')
    expect(http.patch).toHaveBeenLastCalledWith('/api/admin/channel-probe/targets/model', { interval_n: 8 })
  })
  it.each(['model','channel'])('edits a paused %s in the row and confirms only billable activations', async kind=>{
    const targets=[{ ...channel,model_name:null,enabled:false },{ ...model,enabled:false }]
    await mount(targets)
    await click('.ch-summary')
    if(kind==='model') await click('.settings-button')
    else await click('.scope-detail .actions button:last-child')
    const editor=root.querySelector('.inline-settings')!
    const field=editor.querySelector<HTMLSelectElement>('select')!
    field.value='true';field.dispatchEvent(new Event('change'));await flush()
    http.get.mockResolvedValue({data:{targets,config:null,totals,notes:[],generated_at_unix_secs:1000}})
    http.patch.mockResolvedValue({data:{}})
    await click('.inline-settings .save-area button')
    if(kind==='model'){
      expect(editor.textContent).toContain('确认上游请求与费用')
      await click('.inline-settings .save-area button:last-child')
      expect(http.patch).not.toHaveBeenCalled()
    }else expect(http.patch).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/channel',{enabled:true})
  })
})
