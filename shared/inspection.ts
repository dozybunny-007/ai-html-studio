import type { ProjectState } from './types.js'

export interface LayoutIssue {
  blockId: string
  blockTitle: string
  kind: 'overflow' | 'image_crop' | 'contrast' | 'balance' | 'empty_slot'
  severity: 'warning' | 'error'
  message: string
}

export interface LayoutReport {
  totalHeight: number
  blockCount: number
  issueCount: number
  issues: LayoutIssue[]
}

export interface ContentReport {
  hasSourceDocuments: boolean
  missingNumbers: string[]
  omittedSections: Array<{ source: string; excerpt: string }>
  issueCount: number
  summary: string
}

export interface InspectionReport {
  layout: LayoutReport
  content: ContentReport | null
}

export interface AssetMatchReport {
  filledCount: number
  remainingSlots: number
  uncaptionedCount: number
  uncaptionedAssets: Array<{ id: string; originalName: string }>
  assignments: Array<{ blockId: string; blockTitle: string; assetId: string; assetName: string; reason: string }>
}

export interface AssetMatchResponse {
  state: ProjectState
  result: AssetMatchReport
  snapshotId?: string
}
