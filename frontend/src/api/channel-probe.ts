import apiClient from './client'

/** Statuses a single probe run can end in. */
export type ChannelProbeStatus = 'ok' | 'warn' | 'bad' | 'skip' | 'unknown'

/** `channel` fetches the model list; `model` sends one round trip. */
export type ChannelProbeKind = 'channel' | 'model'

export interface ChannelProbeHistoryCell {
  status: ChannelProbeStatus
  at_unix_secs: number
}

export interface ChannelProbeTargetView {
  id: string
  kind: ChannelProbeKind
  channel_id: string
  channel_name: string
  key_id: string
  endpoint_id: string
  model_name: string | null
  enabled: boolean
  freq: string
  interval_n: number
  at_time: string
  week_days: string
  offset_minutes: number
  probe_message: string
  /** Pre-rendered on the server so the page never re-derives the cadence. */
  cadence_text: string
  cadence_is_interval: boolean
  last_run_at_unix_secs: number | null
  last_status: ChannelProbeStatus | null
  last_latency_ms: number | null
  last_status_code: number | null
  last_reason: string | null
  consecutive_failures: number
  next_due_in_seconds: number
  history: ChannelProbeHistoryCell[]
}

export interface ChannelProbeTotals {
  channel_total: number
  channel_ok: number
  channel_warn: number
  channel_bad: number
  channel_skip: number
  channel_unknown: number
  model_total: number
  model_ok: number
  model_warn: number
  model_bad: number
  model_skip: number
  model_unknown: number
  worst: ChannelProbeStatus
}

export interface ChannelProbeNote {
  kind: string
  title: string
  body: string
}

export interface ChannelProbeOverview {
  generated_at_unix_secs: number
  totals: ChannelProbeTotals
  targets: ChannelProbeTargetView[]
  notes: ChannelProbeNote[]
}

export interface ChannelProbeRun {
  id: string
  target_id: string
  kind: ChannelProbeKind
  channel_id: string
  key_id: string
  endpoint_id: string
  model_name: string | null
  status: ChannelProbeStatus
  trigger_source: string
  latency_ms: number | null
  status_code: number | null
  reason: string | null
  detail_json: unknown
  created_at_unix_secs: number
}

export interface ChannelProbeTargetPatch {
  enabled?: boolean
  freq?: string
  interval_n?: number
  at_time?: string
  week_days?: string
  offset_minutes?: number
  probe_message?: string
}

const BASE = '/api/admin/channel-probe'

/**
 * Read-only overview. Cached for the length of one manual refresh so a route
 * change back to this page does not re-hit the database on every mount.
 */
export async function fetchChannelProbeOverview(): Promise<ChannelProbeOverview> {
  const response = await apiClient.get<ChannelProbeOverview>(`${BASE}/overview`)
  return response.data
}

export async function fetchChannelProbeTargets(): Promise<ChannelProbeTargetView[]> {
  const response = await apiClient.get<{ targets: ChannelProbeTargetView[] }>(`${BASE}/targets`)
  return response.data.targets
}

export async function fetchChannelProbeTarget(targetId: string): Promise<ChannelProbeTargetView> {
  const response = await apiClient.get<ChannelProbeTargetView>(`${BASE}/targets/${encodeURIComponent(targetId)}`)
  return response.data
}

export async function patchChannelProbeTarget(
  targetId: string,
  patch: ChannelProbeTargetPatch
): Promise<ChannelProbeTargetView> {
  const response = await apiClient.patch<ChannelProbeTargetView>(
    `${BASE}/targets/${encodeURIComponent(targetId)}`,
    patch
  )
  return response.data
}

export interface ChannelProbeRunResult {
  run: ChannelProbeRun
  status: ChannelProbeStatus
}

export async function runChannelProbeTarget(targetId: string): Promise<ChannelProbeRunResult> {
  const response = await apiClient.post<ChannelProbeRunResult>(
    `${BASE}/targets/${encodeURIComponent(targetId)}/run`
  )
  return response.data
}

export interface ChannelProbeRunQuery {
  limit?: number
  target_id?: string
  channel_id?: string
  kind?: string
  model_name?: string
  status?: string
}

export async function fetchChannelProbeRuns(query: ChannelProbeRunQuery = {}): Promise<ChannelProbeRun[]> {
  const params: Record<string, string> = {}
  if (query.limit) params.limit = String(query.limit)
  if (query.target_id) params.target_id = query.target_id
  if (query.channel_id) params.channel_id = query.channel_id
  if (query.kind) params.kind = query.kind
  if (query.model_name) params.model_name = query.model_name
  if (query.status) params.status = query.status
  const response = await apiClient.get<{ runs: ChannelProbeRun[] }>(`${BASE}/runs`, { params })
  return response.data.runs
}

export interface ChannelProbeEnrollment {
  channel_id: string
  key_id: string
  endpoint_id: string
  models: string[]
}

export interface ChannelProbeCandidate extends ChannelProbeEnrollment {
  channel_name: string
  label: string
}

export async function fetchChannelProbeCandidates(): Promise<ChannelProbeCandidate[]> {
  const response = await apiClient.get<{ candidates: ChannelProbeCandidate[] }>(`${BASE}/candidates`)
  return response.data.candidates
}

export async function enrollChannelProbe(enrollment: ChannelProbeEnrollment): Promise<void> {
  await apiClient.post(`${BASE}/enroll`, enrollment)
}

export const channelProbeApi = {
  fetchCandidates: fetchChannelProbeCandidates,
  enroll: enrollChannelProbe,
  fetchOverview: fetchChannelProbeOverview,
  fetchTargets: fetchChannelProbeTargets,
  fetchTarget: fetchChannelProbeTarget,
  patchTarget: patchChannelProbeTarget,
  runTarget: runChannelProbeTarget,
  fetchRuns: fetchChannelProbeRuns,
}

export default channelProbeApi
