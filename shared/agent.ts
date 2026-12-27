import type { AttachedDocument } from './ai.js'
import type { ProjectState } from './types.js'

export interface AgentPlanBlock {
  id: string
  title: string
  goal: string
  suggestedAssets?: string[]
}

export interface AgentPlan {
  summary: string
  themeDirection: string
  themeVars?: Record<string, string>
  blocks: AgentPlanBlock[]
}

export interface AgentStep {
  id: string
  step: number
  tool?: string
  summary: string
  detail?: string
  status: 'running' | 'done' | 'error'
}

export interface AgentUsage {
  steps: number
  maxSteps: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AgentInput {
  prompt: string
  blockId?: string
  attachedAssetIds?: string[]
  attachedDocuments?: AttachedDocument[]
}

export interface AgentDone {
  summary: string
  state: ProjectState
  snapshotId: string
}

export interface AgentEvents {
  status: { message: string }
  step: AgentStep
  preview: ProjectState
  usage: AgentUsage
  done: AgentDone
  error: { message: string }
}

export type AgentEvent = { [K in keyof AgentEvents]: { event: K; data: AgentEvents[K] } }[keyof AgentEvents]
