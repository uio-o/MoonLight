export type DeepKind = 'quiz' | 'pelican'

const scheduleFields = ['freq', 'at_time', 'week_days', 'interval_n', 'offset_minutes'] as const
const editableFields: Record<DeepKind, readonly string[]> = {
  quiz: ['follow', 'tier', 'threshold', 'ids'],
  pelican: ['source'],
}

export function deepConfigForRequest<T extends object>(kind: DeepKind, config: T | null | undefined): Record<string, unknown> {
  const values = config as Record<string, unknown> | null | undefined
  const source = kind === 'quiz' ? values?.follow : values?.source
  const fields = source === 'channel' || source === 'model'
    ? editableFields[kind]
    : [...editableFields[kind], ...scheduleFields]
  return Object.fromEntries(fields.flatMap(field =>
    values?.[field] === undefined ? [] : [[field, values[field]]],
  ))
}
