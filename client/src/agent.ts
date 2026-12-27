import type { AgentEvent, AgentInput, AgentPlan, AgentUsage } from '../../shared/agent'
import { streamEvents } from './ai'
import { aiHeaders, apiFetch } from './api'

export async function requestPlan(path: string, input: AgentInput, signal: AbortSignal): Promise<{ plan: AgentPlan; usage: AgentUsage }> {
  const response = await apiFetch(`${path}/agent/plan`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...aiHeaders() },
    body: JSON.stringify(input), signal,
  })
  if (!response.ok) {
    const result = await response.json().catch(() => ({}))
    throw new Error(result.error ?? `方案生成失败（${response.status}）`)
  }
  return response.json()
}

export function streamAgent(path: string, input: AgentInput & { plan: AgentPlan }, signal: AbortSignal, onEvent: (event: AgentEvent) => void) {
  return streamEvents<AgentEvent>(`${path}/agent/execute`, input, signal, onEvent)
}
