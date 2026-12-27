export const canvasWidths = [750, 1080, 1200] as const
export type CanvasWidth = typeof canvasWidths[number]

export interface Asset {
  id: string
  filename: string
  originalName: string
  width?: number
  height?: number
  caption?: string
}

export const defaultFolderId = 'default'
export const untitledProject = '未命名推送'
export const maxChatBytes = 2 * 1024 * 1024
export const maxChatTurns = 200

export interface Folder {
  id: string
  name: string
  createdAt: string
  updatedAt: string
}

export function projectFolderId(project: { folderId?: string }, folders: Folder[]) {
  return folders.find(folder => folder.id === project.folderId)?.id
    ?? folders.find(folder => folder.id === defaultFolderId)?.id
    ?? folders[0]?.id
    ?? defaultFolderId
}

export interface Project {
  id: string
  title: string
  folderId?: string
  canvasWidth: CanvasWidth
  themeVars: Record<string, string>
  blockOrder: string[]
  blockTitles: Record<string, string>
  sliceLines: number[]
  assets: Asset[]
  createdAt: string
  updatedAt: string
}

export interface ProjectState {
  project: Project
  blocks: Record<string, string>
}

export interface SnapshotInfo {
  id: string
  createdAt: string
  label: string
}

export interface StudioConfig {
  baseUrl: string
  apiKey: string
  model: string
  exportScale: 2 | 3
  exportFormat: 'png' | 'pdf' | 'html'
}
