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
  http.get.mockResolvedValue({ data: { generated_at_unix_secs: 1000, targets, totals, notes: [] } })
  root = document.createElement('div')
  document.body.append(root)
  app = createApp(ChannelProbeView)
  app.mount(root)
  await flush()
}
async function click(selector: string) {
  const el = root.querySelector<HTMLButtonElement>(selector)
  expect(el, selector).toBeTruthy()
  el!.click(); await flush()
}
function rowTitles(name: string) {
  const row = [...root.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes(name))
  return [...row!.querySelectorAll('button[aria-label][title].h-4')].map(cell => cell.getAttribute('title'))
}
describe('channel probe dashboard', () => {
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
  it('switches only the selected route history and opens the editor only from settings', async () => {
    const routes = [
      { key: 'primary', endpoint: 'chat', reason: '无法构造上游请求地址', cadence: '每小时' },
      { key: 'primary', endpoint: 'responses', reason: '端点格式暂不支持一句话探针', cadence: '每2小时' },
      { key: 'backup', endpoint: 'chat', reason: '模型探针缺少模型名', cadence: '每3小时' },
    ]
    await mount([channel, ...routes.map((route,index) => ({ ...model, id: `model-${index}`, key_id:route.key, endpoint_id:route.endpoint, cadence_text:route.cadence, history:[{status:'skip', at_unix_secs:100+index, reason:route.reason}] }))])
    await click('.ch-summary')
    expect(root.querySelectorAll('article.model')).toHaveLength(1)
    for (const [index,route] of routes.entries()) {
      const tags=root.querySelectorAll<HTMLButtonElement>('.model-summary .tag')
      tags[index].click(); await flush()
      expect(tags[index].getAttribute('aria-pressed')).toBe('true')
      expect(root.querySelectorAll('.model-summary .tag[aria-pressed=true]')).toHaveLength(1)
      const history=root.querySelector('.model .history')!
      expect(history.textContent).toContain(route.cadence)
      expect(history.querySelector('.strip-cell')?.getAttribute('aria-label')).toContain(route.reason)
      expect(root.querySelector('.model-detail, .inline-settings')).toBeNull()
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
    const button = (label: string) => [...root.querySelectorAll('button')].find(node => node.textContent?.trim() === label)
    const failed = { id: 'failed', created_at_unix_secs: Math.floor(Date.now() / 1000), reason: '未评分', detail_json: { has_artwork: true, scoring_failed: true } }
    const expired = { id: 'expired', created_at_unix_secs: 1, reason: '覆盖 1/6', detail_json: { artwork_expired: true, scores: [2], evidence: ['原有依据'] } }
    http.get.mockResolvedValueOnce({ data: { runs: [failed, expired] } })
    button('鹈鹕作品历史')!.click()
    await flush()
    expect(root.textContent).toContain('原作已到期清理')
    expect(root.textContent).toContain('原有依据')
    http.post.mockResolvedValueOnce({ data: { ...failed, reason: '评分已更新', detail_json: { has_artwork: true, scores: [1] } } })
    button('重新评分')!.click()
    await flush()
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/runs/failed/rescore')
    expect(root.textContent).toContain('评分已更新')
    expect(button('重新评分')).toBeUndefined()
  })
  it('cancels the cost confirmation without enabling or dispatching the selected model', async () => {
    await mount([model,channel])
    await click('.ch-summary')
    await click('.model-summary')
    const button=(label:string)=>[...root.querySelectorAll('button')].find(b=>b.textContent?.trim()===label)!
    const target={ model:'hy4-preview',channel:'workbuddy',key:'key',endpoint:'endpoint',config:null,enabled:true }
    http.get.mockResolvedValueOnce({data:target})
    button('鹈鹕检验设置').click()
    await flush()
    http.post.mockResolvedValueOnce({data:{target,frequency:'每周一 18:00',monthly_runs:4.348,unit_usd:null,monthly_usd:null,input_token_budget:300,output_token_budget:4096}})
    button('核对排程与费用').click()
    await flush()
    expect(root.textContent).toContain('workbuddy / endpoint / key / hy4-preview')
    expect(root.textContent).toContain('4.35 次')
    expect(root.textContent).toContain('暂无法估算')
    button('取消').click()
    await flush()
    expect(http.put).not.toHaveBeenCalled()
    expect(http.post.mock.calls.map(([url])=>url)).toEqual(['/api/admin/channel-probe/targets/model/pelican/quote'])
  })
  it('fetches the selected artwork only when opened from model history', async () => {
    await mount([model, channel])
    await click('.ch-summary')
    await click('.model-summary')
    const button = (label: string) => [...root.querySelectorAll('button')].find(node => node.textContent?.trim() === label)!
    expect(http.get.mock.calls.some(([url]) => url.includes('/runs'))).toBe(false)
    http.get.mockResolvedValueOnce({ data: { runs: [{ id: 'run-123', created_at_unix_secs: 42, detail_json: { has_artwork: true } }] } })
    button('鹈鹕作品历史').click()
    await flush()
    expect(http.get).toHaveBeenLastCalledWith('/api/admin/channel-probe/runs', { params: { target_id: 'model', kind: 'pelican', limit: '30' } })
    expect(root.querySelector('.model-detail img')).toBeNull()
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
    expect(root.querySelector('.model-summary .tag')?.textContent).toContain('endpoint · 跳过·未发起推理')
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
    await click('.model .recent summary')
    const rows = root.querySelectorAll('.model .recent tbody tr')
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
    expect(root.querySelector('.model-detail')?.textContent).toContain('题库检验')
    http.post.mockResolvedValue({ data: { status: 'ok' } })
    await click('.model-detail .actions button')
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
    await click('.model-detail .actions button')
    expect(confirmMock).not.toHaveBeenCalled()
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/api/admin/channel-probe/targets/model/run')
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
