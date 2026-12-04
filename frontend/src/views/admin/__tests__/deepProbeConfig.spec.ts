import { describe, expect, it } from 'vitest'
import { deepConfigForRequest } from '../deepProbeConfig'

const stale = {
  freq: 'week',
  at_time: '18:00',
  week_days: '1',
  interval_n: 7,
  offset_minutes: 15,
  approved_schedule: { freq: 'day' },
  paused: false,
}

describe('deepConfigForRequest', () => {
  it.each(['quiz', 'pelican'] as const)('keeps the complete independent %s schedule', kind => {
    const source = kind === 'quiz'
      ? { follow: 'independent', tier: 'full', threshold: 85, ids: ['a'] }
      : { source: 'independent' }
    expect(deepConfigForRequest(kind, { ...stale, ...source })).toEqual({
      ...source,
      freq: 'week',
      at_time: '18:00',
      week_days: '1',
      interval_n: 7,
      offset_minutes: 15,
    })
  })

  it.each(['channel', 'model'] as const)('omits hidden quiz schedule fields after switching to %s', follow => {
    expect(deepConfigForRequest('quiz', {
      ...stale,
      follow,
      tier: 'custom',
      threshold: 90,
      ids: ['a', 'b'],
    })).toEqual({ follow, tier: 'custom', threshold: 90, ids: ['a', 'b'] })
  })

  it.each(['channel', 'model'] as const)('omits hidden pelican schedule fields after switching to %s', source => {
    expect(deepConfigForRequest('pelican', { ...stale, source })).toEqual({ source })
  })

  it('supports a channel to model switch without retaining stale schedule state', () => {
    const channel = deepConfigForRequest('quiz', { ...stale, follow: 'channel', tier: 'quick', threshold: 80, ids: null })
    expect(deepConfigForRequest('quiz', { ...stale, ...channel, follow: 'model' })).toEqual({
      follow: 'model', tier: 'quick', threshold: 80, ids: null,
    })
  })
})
