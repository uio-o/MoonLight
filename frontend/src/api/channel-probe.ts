import apiClient from './client'

export interface TrafficRoute {
  provider_id: string | null
  endpoint_id: string | null
  key_id: string | null
  api_format: string | null
  provider_name: string | null
  endpoint_enabled: boolean | null
  model_name: string | null
  total: number
  success: number
  failed: number
  unknown_source: number
}
export interface TrafficHealth {
  routes?: TrafficRoute[]
  unknown_source?: number
  requests: Record<string, number>
  attempts: Record<string, number>
  unconfirmed_candidates: number
  requests_without_candidates: number
  probes: Record<string, number>
}

export async function fetchTrafficHealth(from: string, to: string, signal: AbortSignal) {
  const params = { from_ms: Date.parse(from), to_ms: Date.parse(to) }
  return (await apiClient.get<TrafficHealth>(BASE + '/traffic-health', { params, signal })).data
}

/** Statuses a single probe run can end in. */
export type ChannelProbeStatus = 'ok' | 'warn' | 'bad' | 'skip' | 'unknown'

/** `channel` fetches the model list; `model` sends one round trip. */
export type ChannelProbeKind = 'channel' | 'model'

export interface ChannelProbeHistoryCell {
  reason?: string | null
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
  archived?: boolean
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
  kind: ChannelProbeKind | 'pelican'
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
  archived?: boolean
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
 * Put every target on one footing before any view sees it.
 *
 * The page reads "the most recent check" as `history[0]`, so the array must be
 * newest-first no matter what order the server happened to return. Sorting here
 * — rather than trusting each caller — means an ascending response renders the
 * same latest result as a descending one. Status and reason both come from that
 * one newest cell, so the two can never disagree about which run they describe.
 */
function withLatestResult(target: ChannelProbeTargetView): ChannelProbeTargetView {
  const history = [...target.history].sort((left, right) => right.at_unix_secs - left.at_unix_secs)
  const latest = history[0]
  if (!latest) return target
  const matchesStamp = latest.at_unix_secs === target.last_run_at_unix_secs && latest.status === target.last_status
  return {
    ...target,
    history,
    last_status: latest.status,
    last_run_at_unix_secs: latest.at_unix_secs,
    last_reason: latest.reason ?? (matchesStamp ? target.last_reason : null),
    last_latency_ms: matchesStamp ? target.last_latency_ms : null,
    last_status_code: matchesStamp ? target.last_status_code : null,
  }
}

/**
 * Read-only overview. Cached for the length of one manual refresh so a route
 * change back to this page does not re-hit the database on every mount.
 */
export async function fetchChannelProbeOverview(): Promise<ChannelProbeOverview> {
  const response = await apiClient.get<ChannelProbeOverview>(`${BASE}/overview`)
  return { ...response.data, targets: response.data.targets.map(withLatestResult) }
}

export async function fetchChannelProbeTargets(): Promise<ChannelProbeTargetView[]> {
  const response = await apiClient.get<{ targets: ChannelProbeTargetView[] }>(`${BASE}/targets`)
  return response.data.targets.map(withLatestResult)
}

export async function fetchChannelProbeTarget(targetId: string): Promise<ChannelProbeTargetView> {
  const response = await apiClient.get<ChannelProbeTargetView>(`${BASE}/targets/${encodeURIComponent(targetId)}`)
  return withLatestResult(response.data)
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

export async function fetchPelicanArtwork(runId: string): Promise<string> {
  const response = await apiClient.get<{ svg: string }>(
    `${BASE}/runs/${encodeURIComponent(runId)}/artwork`
  )
  return response.data.svg
}

export async function rescorePelicanArtwork(runId: string): Promise<ChannelProbeRun> {
  const response = await apiClient.post<ChannelProbeRun>(BASE + '/runs/' + encodeURIComponent(runId) + '/rescore')
  return response.data
}

export interface ChannelProbeEnrollment {
  model_only?: boolean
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
