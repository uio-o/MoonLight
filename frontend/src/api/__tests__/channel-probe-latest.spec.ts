import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }))

vi.mock('@/api/client', () => ({
  default: { get: apiMocks.get, post: apiMocks.post, patch: apiMocks.patch },
}))

import {
  fetchChannelProbeOverview,
  fetchChannelProbeTarget,
  fetchChannelProbeTargets,
  type ChannelProbeTargetView,
} from '@/api/channel-probe'

/** One target whose 30 runs the server may hand back in either order. */
function targetWithRuns(runs: ChannelProbeTargetView['history']): ChannelProbeTargetView {
  return {
    id: 'md-workbuddy-hy4', kind: 'model', channel_id: 'workbuddy', channel_name: 'Workbuddy',
    key_id: 'key', endpoint_id: 'ep', model_name: 'hy4-preview', enabled: true,
    freq: 'hour', interval_n: 1, at_time: '12:00', week_days: '1', offset_minutes: 0,
    probe_message: '请回复 OK', cadence_text: '每小时', cadence_is_interval: true,
    last_run_at_unix_secs: 1796075600, last_status: 'skip', last_latency_ms: null,
    last_status_code: null, last_reason: '最新的记录：上游鉴权不可用，可能是 OAuth 授权已过期',
    consecutive_failures: 0, next_due_in_seconds: 3300, history: runs,
  }
}

/** The newest run carries its own reason; the oldest one carries a different one. */
const runs = [
  { status: 'skip' as const, at_unix_secs: 1795971200, reason: '最早的记录：端点格式暂不支持一句话探针' },
  { status: 'ok' as const, at_unix_secs: 1795974800 },
  { status: 'skip' as const, at_unix_secs: 1796075600, reason: '最新的记录：上游鉴权不可用，可能是 OAuth 授权已过期' },
]

beforeEach(() => {
  vi.resetAllMocks()
})

describe('channel probe reads the newest run regardless of response order', () => {
  it.each([
    { name: 'ascending', runs },
    { name: 'descending', runs: [...runs].reverse() },
  ])('shows the same latest result for a $name response', async ({ runs: ordered }) => {
    const target = targetWithRuns(ordered)
    apiMocks.get.mockResolvedValue({ data: { targets: [target] } })
    const [fromOverview] = (await fetchChannelProbeOverview()).targets
    expect(fromOverview.history[0]).toEqual(runs[2])
    expect(fromOverview.last_status).toBe('skip')
    expect(fromOverview.last_reason).toBe('最新的记录：上游鉴权不可用，可能是 OAuth 授权已过期')

    apiMocks.get.mockResolvedValue({ data: { targets: [target] } })
    const [fromList] = await fetchChannelProbeTargets()
    expect(fromList.history[0]).toEqual(runs[2])
    expect(fromList.last_reason).toBe('最新的记录：上游鉴权不可用，可能是 OAuth 授权已过期')

    apiMocks.get.mockResolvedValue({ data: target })
    const fromOne = await fetchChannelProbeTarget(target.id)
    expect(fromOne.history[0]).toEqual(runs[2])
    expect(fromOne.last_reason).toBe('最新的记录：上游鉴权不可用，可能是 OAuth 授权已过期')
  })

  it('never shows an older run’s reason as the latest one', async () => {
    apiMocks.get.mockResolvedValue({ data: { targets: [targetWithRuns(runs)] } })
    const [target] = (await fetchChannelProbeOverview()).targets
    expect(target.last_reason).not.toContain('最早的记录')
    // Status and reason both describe the newest cell, so they cannot disagree.
    expect(target.last_status).toBe(target.history[0].status)
    expect(target.last_reason).toBe(target.history[0].reason)
  })
})
