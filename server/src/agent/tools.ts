import { randomUUID } from 'node:crypto'
import type { Response } from 'express'
import { maxDocumentChars } from '../../../shared/ai.js'
import { autoMatchAssets } from './auto-match.js'
import { inspectContent } from './inspect-content.js'
import { inspectLayout } from './inspect-layout.js'
import { projectAssetPath } from '../../../shared/render.js'
import type { ProjectState } from '../../../shared/types.js'
import { htmlExcerpt, sectionHtml } from '../html.js'
import { HttpError } from '../store.js'

type Params = Record<string, unknown>
export interface ToolContext {
  draft: ProjectState
  blockId?: string
  port: number
  attachedDocuments?: Array<{ name: string; text: string }>
  signal: AbortSignal
  response: Response
}
interface AgentTool {
  name: string
  description: string
  parameters: Params
  mutates?: boolean
  completes?: boolean
  execute: (args: Params, ctx: ToolContext) => Params | Promise<Params>
}

const themeKeys = [
  '--bg-primary', '--bg-surface', '--text-primary', '--text-muted', '--accent', '--border',
  '--font-serif', '--font-sans', '--font-mono',
]

export function record(value: unknown): Params {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '参数必须是对象')
  return value as Params
}

export function requiredText(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HttpError(400, `${label}无效`)
  return value.trim()
}

export function themeValues(value: unknown) {
  return Object.fromEntries(Object.entries(record(value)).map(([key, entry]) => {
    const text = requiredText(entry, '主题变量', 500)
    if (!themeKeys.includes(key) || /[<>{};\\\u0000-\u001f]|url\s*\(/i.test(text)) throw new HttpError(400, '主题变量无效')
    return [key, text]
  }))
}

export function projectOutline({ project, blocks }: ProjectState) {
  return {
    canvasWidth: project.canvasWidth,
    themeVars: project.themeVars,
    blocks: project.blockOrder.map(id => ({ id, title: project.blockTitles[id] ?? '区块', excerpt: htmlExcerpt(blocks[id]) })),
    assets: project.assets.map(({ id, originalName, filename, width, height, caption }) => ({
      id, originalName, url: projectAssetPath(project.id, filename), width: width ?? null, height: height ?? null,
      aspectRatio: width && height ? width / height : null, caption: caption ?? '',
    })),
  }
}

const string = { type: 'string' }
const schema = (properties: Params, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })

export const agentTools: readonly AgentTool[] = [
  {
    name: 'get_project_state', description: '读取画布宽度、主题、区块大纲和图片素材，可按 blockId 读取完整区块 HTML',
    parameters: schema({ blockId: string }),
    execute({ blockId }, { draft }) {
      if (blockId === undefined) return projectOutline(draft)
      const id = requiredText(blockId, '区块编号', 120)
      if (!Object.hasOwn(draft.blocks, id)) throw new HttpError(400, '找不到区块')
      return { blockId: id, title: draft.project.blockTitles[id], html: draft.blocks[id] }
    },
  },
  {
    name: 'set_theme', description: '合并更新全局主题变量',
    parameters: schema({ themeVars: schema(Object.fromEntries(themeKeys.map(key => [key, string]))) }, ['themeVars']),
    mutates: true,
    execute({ themeVars }, { draft }) {
      draft.project.themeVars = { ...draft.project.themeVars, ...themeValues(themeVars) }
      return { themeVars: draft.project.themeVars }
    },
  },
  {
    name: 'write_block', description: '创建完整 section 或按 blockId 更新，insertIndex 从 0 开始',
    parameters: schema({ title: string, html: string, blockId: string, insertIndex: { type: 'integer', minimum: 0 } }, ['title', 'html']),
    mutates: true,
    execute(args, { draft, blockId: target }) {
      const { project, blocks } = draft
      const id = args.blockId === undefined ? randomUUID() : requiredText(args.blockId, '区块编号', 120)
      if ((target && id !== target) || (args.blockId !== undefined && !Object.hasOwn(blocks, id))) {
        throw new HttpError(400, '找不到可编辑的区块')
      }
      const title = requiredText(args.title, '区块标题', 120)
      const index = args.insertIndex === undefined ? project.blockOrder.length : args.insertIndex
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > project.blockOrder.length) {
        throw new HttpError(400, '插入位置无效')
      }
      const html = sectionHtml(requiredText(args.html, '区块 HTML', 3_000_000), id, true)
      if (args.blockId === undefined) project.blockOrder.splice(index, 0, id)
      project.blockTitles[id] = title
      blocks[id] = html
      return { blockId: id, title }
    },
  },
  {
    name: 'delete_block', description: '按编号删除区块', parameters: schema({ blockId: string }, ['blockId']),
    mutates: true,
    execute(args, { draft }) {
      const blockId = requiredText(args.blockId, '区块编号', 120)
      if (!Object.hasOwn(draft.blocks, blockId)) throw new HttpError(400, '找不到区块')
      draft.project.blockOrder = draft.project.blockOrder.filter(id => id !== blockId)
      delete draft.project.blockTitles[blockId]
      delete draft.blocks[blockId]
      return { blockId }
    },
  },
  {
    name: 'reorder_blocks', description: '设置完整区块顺序，每个区块编号恰好出现一次',
    parameters: schema({ blockOrder: { type: 'array', items: string } }, ['blockOrder']), mutates: true,
    execute({ blockOrder }, { draft }) {
      if (!Array.isArray(blockOrder) || blockOrder.length !== draft.project.blockOrder.length ||
          new Set(blockOrder).size !== blockOrder.length ||
          blockOrder.some(id => typeof id !== 'string' || !Object.hasOwn(draft.blocks, id))) {
        throw new HttpError(400, '区块顺序必须包含每个区块一次')
      }
      draft.project.blockOrder = blockOrder
      return { blockOrder }
    },
  },
  {
    name: 'set_slice_lines', description: '设置导出裁切线的位置（像素）',
    parameters: schema({ sliceLines: { type: 'array', items: { type: 'number', minimum: 0 } } }, ['sliceLines']), mutates: true,
    execute({ sliceLines }, { draft }) {
      if (!Array.isArray(sliceLines) || sliceLines.some(line => typeof line !== 'number' || !Number.isFinite(line) || line < 0)) {
        throw new HttpError(400, '裁切线位置无效')
      }
      draft.project.sliceLines = sliceLines
      return { sliceLines }
    },
  },
  {
    name: 'auto_match_assets', description: '按图片说明和比例为草稿中的占位框匹配项目素材',
    parameters: schema({}), mutates: true,
    execute: async (_args, ctx) => ({ ...await autoMatchAssets(ctx) }),
  },
  {
    name: 'inspect_layout', description: '渲染草稿并检查溢出、图片、对比度、区块高度及空占位',
    parameters: schema({}),
    execute: async (_args, ctx) => ({ ...await inspectLayout(ctx) }),
  },
  {
    name: 'inspect_content', description: '核对来源文档的数字事实和主要段落，可指定来源文本',
    parameters: schema({ sourceText: string }),
    execute: ({ sourceText }, ctx) => ({
      ...inspectContent(ctx, sourceText === undefined ? undefined : requiredText(sourceText, '来源文本', maxDocumentChars)),
    }),
  },
  {
    name: 'finish_task', description: '完成方案后提交简短的执行总结',
    parameters: schema({ summary: string }, ['summary']), completes: true,
    execute: ({ summary }) => ({ summary: requiredText(summary, '执行总结', 500) }),
  },
]
