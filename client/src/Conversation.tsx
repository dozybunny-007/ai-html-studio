import { ArrowUp, Check, CircleAlert, ClipboardCheck, FileText, ImagePlus, Images, LoaderCircle, Sparkles, Square, Undo2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { documentExtensions, maxDocuments, missingApiKey, type AttachedDocument, type ExtractedDocument, type AIDone, type AIEvent, type AIRequest } from '../../shared/ai'
import type { AgentDone, AgentEvent, AgentInput, AgentPlan, AgentStep, AgentUsage } from '../../shared/agent'
import type { AssetMatchResponse, InspectionReport, LayoutIssue } from '../../shared/inspection'
import { requestPlan } from './agent'
import { AgentPlanCard } from './AgentPlanCard'
import { maxChatBytes, maxChatTurns, untitledProject, type Asset, type Project } from '../../shared/types'
import { api, assetUrl, projectPath } from './api'
import { useDismissPopover } from './Popover'

interface Turn {
  text: string
  mode?: 'quick' | 'agent'
  context?: string
  status: string
  titles: string[]
  snapshotId?: string
  restored?: boolean
  inspection?: { report: InspectionReport; documents: AttachedDocument[] }
  agent?: { input: AgentInput; plan?: AgentPlan; running?: boolean; steps: AgentStep[]; usage?: AgentUsage }
}

const chatWrites = new Map<string, Promise<void>>()

function saveHistory(path: string, history: Turn[]) {
  const turns = history.slice(-maxChatTurns)
  const encoder = new TextEncoder()
  let bytes = 2 + Math.max(0, turns.length - 1)
  for (const turn of turns) bytes += encoder.encode(JSON.stringify(turn)).length
  while (bytes > maxChatBytes && turns.length > 1) {
    bytes -= encoder.encode(JSON.stringify(turns.shift())).length + 1
  }
  const write = (chatWrites.get(path) ?? Promise.resolve()).catch(() => {})
    .then(() => api<void>(path, 'PUT', { turns }))
  chatWrites.set(path, write)
  const clear = () => { if (chatWrites.get(path) === write) chatWrites.delete(path) }
  void write.then(clear, clear)
  return write
}

interface Props {
  context: { id: string; label: string } | null
  composer: React.RefObject<HTMLTextAreaElement | null>
  project: Project | undefined
  disabled: boolean
  pendingChanges: boolean
  hasApiKey: boolean | null
  onBusy: (busy: boolean) => void
  onRename: (id: string, title: string) => Promise<boolean>
  onGlobal: () => void
  onSettings: () => void
  onRun: (request: AIRequest, signal: AbortSignal, onEvent: (event: AIEvent) => void) => Promise<AIDone | undefined>
  onExecute: (input: AgentInput & { plan: AgentPlan }, signal: AbortSignal, onEvent: (event: AgentEvent) => void) => Promise<AgentDone | undefined>
  onRestore: (snapshotId: string) => Promise<boolean>
  onAutoMatch: () => Promise<AssetMatchResponse>
  onUpload: (files: File[]) => Promise<Asset[]>
  onCaption: (asset: Asset, caption: string) => void
}

export function Conversation({ context, composer, project, disabled, pendingChanges, hasApiKey, onBusy, onRename, onGlobal, onSettings, onRun, onExecute, onRestore, onAutoMatch, onUpload, onCaption }: Props) {
  const [agentMode, setAgentMode] = useState(false)
  const [draft, setDraft] = useState('')
  const [append, setAppend] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [historyReady, setHistoryReady] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [historyRetry, setHistoryRetry] = useState(0)
  const savedTurns = useRef<Turn[]>([])
  const [utilityRunning, setUtilityRunning] = useState<'inspect' | 'match' | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(false)
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [attachedIds, setAttachedIds] = useState<string[]>([])
  const [documents, setDocuments] = useState<ExtractedDocument[]>([])
  const [uploadError, setUploadError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const active = useRef<AbortController | null>(null)
  const uploadActive = useRef(false)
  const feed = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const documentPicker = useRef<HTMLInputElement>(null)
  const gallery = useRef<HTMLDivElement>(null)
  const assets = project?.assets ?? []
  const attachments = attachedIds.flatMap(id => assets.filter(asset => asset.id === id))
  const locked = disabled || busy
  const chatPath = project ? `${projectPath(project.id)}/chat` : undefined
  useDismissPopover(galleryOpen, gallery, () => setGalleryOpen(false))

  useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [turns])
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => { if (hasApiKey) setNotice(false) }, [hasApiKey])

  useEffect(() => { onBusy(busy) }, [busy, onBusy])

  useEffect(() => {
    if (!chatPath || historyReady) return
    let active = true
    void (chatWrites.get(chatPath) ?? Promise.resolve()).catch(() => {})
      .then(() => api<Turn[]>(chatPath)).then(history => {
        if (!active) return
        const turns = history.filter(turn => turn && typeof turn.text === 'string' && Array.isArray(turn.titles))
        savedTurns.current = turns
        setTurns(turns)
        setHistoryReady(true)
        setHistoryError('')
      }).catch(() => {
        if (active) setHistoryError('无法加载对话记录')
      })
    return () => { active = false }
  }, [chatPath, historyReady, historyRetry])

  useEffect(() => {
    if (!chatPath || !historyReady || busy || turns === savedTurns.current) return
    let active = true
    void saveHistory(chatPath, turns).then(() => {
      if (!active) return
      savedTurns.current = turns
      setHistoryError('')
    }).catch(() => {
      if (active) setHistoryError('无法保存对话记录')
    })
    return () => { active = false }
  }, [chatPath, historyReady, busy, turns, historyRetry])

  function update(index: number, change: (turn: Turn) => Turn) {
    setTurns(previous => previous.map((turn, current) => current === index ? change(turn) : turn))
  }

  async function upload(files: File[]) {
    if (!files.length || !project || locked || uploadActive.current) return
    uploadActive.current = true
    setUploading(true)
    setUploadError('')
    try {
      const images = files.filter(file => file.type.startsWith('image/'))
      const candidates = files.filter(file => documentExtensions.some(extension => file.name.toLowerCase().endsWith(extension)))
      const accepted = candidates.slice(0, maxDocuments - documents.length)
      const errors: string[] = []
      if (candidates.length > accepted.length) errors.push(`每次最多附加 ${maxDocuments} 个文档`)
      if (!images.length && !candidates.length) errors.push('请选择图片、Word、PDF、Markdown 或 TXT 文件')
      const uploaded = await onUpload(images)
      setAttachedIds(previous => [...previous, ...uploaded.map(asset => asset.id)])
      for (const file of accepted) {
        const form = new FormData()
        form.append('file', file)
        try {
          const document = await api<ExtractedDocument>(`${projectPath(project.id)}/documents/extract`, 'POST', form)
          setDocuments(previous => [...previous, document])
        } catch (error) {
          errors.push(`${file.name} · ${error instanceof Error ? error.message : '上传失败'}`)
        }
      }
      setUploadError(errors.join('；'))
    } finally {
      uploadActive.current = false
      setUploading(false)
    }
  }

  function toggleAttachment(id: string) {
    setAttachedIds(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id])
  }

  async function submit(repair?: { prompt: string; blockId?: string; attachedDocuments: AttachedDocument[] }) {
    const sourceKind = documents.length ? '文档' : attachments.length ? '图片' : ''
    const text = repair?.prompt ?? (draft.trim() || (sourceKind
      ? context ? `根据附加${sourceKind}精修当前区块。` : `根据附加${sourceKind}生成排版。`
      : ''))
    if (!project || !historyReady || !text || locked || pendingChanges || uploadActive.current || active.current) return
    if (hasApiKey === false) {
      setNotice(true)
      return
    }
    const isAgent = agentMode || !!repair
    const controller = new AbortController()
    active.current = controller
    const index = turns.length
    const attachedAssetIds = repair ? [] : attachments.map(asset => asset.id)
    const attachedDocuments = repair?.attachedDocuments ?? documents.map(document => ({ name: document.originalName, text: document.text }))
    const request: AIRequest = context
      ? { kind: 'refine', blockId: context.id, prompt: text, attachedAssetIds, attachedDocuments }
      : { kind: 'generate', prompt: text, mode: append ? 'append' : 'replace', attachedAssetIds, attachedDocuments }
    const input = { prompt: text, blockId: repair ? repair.blockId : context?.id, attachedAssetIds, attachedDocuments }
    setTurns(previous => [...previous, {
      text: repair ? '根据自检报告生成修复方案' : text, context: repair ? undefined : context?.label,
      mode: isAgent ? 'agent' : 'quick', status: isAgent ? '正在规划排版…' : '正在连接模型…', titles: [],
      agent: isAgent ? { input, steps: [] } : undefined,
    }])
    if (!repair) {
      setDraft('')
      setAttachedIds([])
      setDocuments([])
      setUploadError('')
      setGalleryOpen(false)
    }
    setBusy(true)
    setNotice(false)

    try {
      if (!repair && project.title === untitledProject && !project.blockOrder.length && !turns.some(turn => turn.mode)) {
        const filename = documents[0]?.originalName ?? attachments[0]?.originalName
        const source = draft.trim() || filename?.replace(/\.[^.]+$/, '') || text
        const title = Array.from(source.replace(/\s+/g, ' ').trim()).slice(0, 24).join('')
        if (title && !await onRename(project.id, title)) throw new Error('无法自动命名推送')
        controller.signal.throwIfAborted()
      }
      if (isAgent) {
        const { plan } = await requestPlan(projectPath(project.id), input, controller.signal)
        update(index, turn => ({ ...turn, status: '', agent: { input, plan, steps: [] } }))
        return
      }
      const result = await onRun(request, controller.signal, ({ event, data }) => {
        if (event === 'status') update(index, turn => ({ ...turn, status: data.message }))
        if (event === 'token') {
          const status = request.kind === 'refine' ? '正在精修区块…' : '正在生成区块…'
          update(index, turn => turn.status === status ? turn : { ...turn, status })
        }
        if (event === 'block') update(index, turn => ({ ...turn, titles: [...turn.titles, data.title] }))
      })
      if (result) {
        update(index, turn => ({
          ...turn,
          status: request.kind === 'refine' ? '已精修区块' : `已生成 ${result.blocks.length} 个区块`,
          titles: result.blocks.map(block => block.title),
          snapshotId: result.snapshotId,
        }))
      } else {
        update(index, turn => ({ ...turn, status: '已取消生成', titles: [] }))
        setDraft(draft)
        setAttachedIds(attachedAssetIds)
        setDocuments(documents)
      }
    } catch (error) {
      const message = controller.signal.aborted ? (isAgent ? '已取消规划' : '已取消生成') :
        error instanceof Error ? error.message : 'AI 请求失败'
      if (message === missingApiKey) setNotice(true)
      update(index, turn => ({ ...turn, status: message, titles: [] }))
      if (!repair) {
        setDraft(draft)
        setAttachedIds(attachedAssetIds)
        setDocuments(documents)
      }
    } finally {
      active.current = null
      setBusy(false)
    }
  }

  async function execute(index: number, plan: AgentPlan) {
    const agent = turns[index]?.agent
    if (!agent?.plan || locked || pendingChanges || uploadActive.current || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    update(index, turn => ({ ...turn, status: '正在连接模型…', agent: { ...agent, plan, running: true, steps: [] } }))
    try {
      const result = await onExecute({ ...agent.input, plan }, controller.signal, ({ event, data }) => {
        if (event === 'status') update(index, turn => ({ ...turn, status: data.message }))
        if (event === 'usage') update(index, turn => ({ ...turn, agent: { ...turn.agent!, usage: data } }))
        if (event === 'step') update(index, turn => {
          const steps = turn.agent!.steps
          return { ...turn, agent: { ...turn.agent!, steps: steps.some(step => step.id === data.id)
            ? steps.map(step => step.id === data.id ? data : step) : [...steps, data] } }
        })
      })
      update(index, turn => ({
        ...turn, status: result?.summary ?? '已停止执行', snapshotId: result?.snapshotId,
        agent: { ...turn.agent!, plan: result ? undefined : plan },
      }))
    } catch (error) {
      update(index, turn => ({ ...turn, status: error instanceof Error ? error.message : '执行失败' }))
    } finally {
      update(index, turn => ({
        ...turn, agent: { ...turn.agent!, running: false, steps: turn.agent!.steps.map(step =>
          step.status === 'running' ? { ...step, status: 'error', detail: '执行中断' } : step) },
      }))
      active.current = null
      setBusy(false)
    }
  }

  async function runUtility(action: 'inspect' | 'match') {
    if (!project || !historyReady || locked || pendingChanges || uploadActive.current || active.current) return
    const controller = new AbortController()
    active.current = controller
    const index = turns.length
    const title = action === 'inspect' ? '自检当前页' : '自动配图'
    const source = documents.map(document => ({ name: document.originalName, text: document.text }))
    setBusy(true)
    setUtilityRunning(action)
    setTurns(previous => [...previous, { text: title, status: `正在${title}…`, titles: [] }])
    try {
      if (action === 'inspect') {
        const report = await api<InspectionReport>(`${projectPath(project.id)}/inspect`, 'POST', { attachedDocuments: source }, controller.signal)
        update(index, turn => ({ ...turn, status: '', inspection: { report, documents: source } }))
      } else {
        const { result, snapshotId } = await onAutoMatch()
        const captionHint = result.uncaptionedCount ? `有 ${result.uncaptionedCount} 张素材未填写说明，补充说明可提高匹配准确度。` : ''
        update(index, turn => ({ ...turn, snapshotId,
          status: `已填充 ${result.filledCount} 处图片占位，剩余 ${result.remainingSlots} 处。${captionHint}`,
        }))
      }
    } catch (error) {
      update(index, turn => ({ ...turn, status: controller.signal.aborted ? '已停止自检' : error instanceof Error ? error.message : '操作失败' }))
    } finally {
      active.current = null
      setUtilityRunning(null)
      setBusy(false)
    }
  }

  function repairInspection(inspection: NonNullable<Turn['inspection']>) {
    const { layout, content } = inspection.report
    const affected = [...new Set(layout.issues.map(issue => issue.blockId))]
    const prompt = [
      '根据以下自检结果制定修复方案，仅修改与所列问题相关的现有区块。保留其它内容和全局主题。',
      ...layout.issues.map(issue => `- ${issue.blockTitle}（blockId ${issue.blockId}）[${issue.kind}] ${issue.message}`),
      ...(content?.missingNumbers.length ? [`- 补齐来源中的数字事实：${content.missingNumbers.join('、')}`] : []),
      ...(content?.omittedSections.map(({ source, excerpt }) => `- 核对疑似遗漏的段落「${excerpt}」（${source}）`) ?? []),
    ].join('\n').slice(0, 20_000)
    setAgentMode(true)
    void submit({ prompt, blockId: affected.length === 1 && !content?.issueCount ? affected[0] : undefined,
      attachedDocuments: inspection.documents })
  }

  const executing = turns.some(turn => turn.agent?.running)

  return (
    <aside className="conversation" aria-label="AI 对话">
      <div className="chat-feed" ref={feed}>
        {turns.length ? turns.map((turn, index) => (
          <div className="chat-turn" key={index}>
            <div className="user-message">{turn.context && <span>{turn.context}</span>}{turn.text}</div>
            <div className="assistant-message">
              {turn.status && <p role="status">{(turn.agent?.running || (busy && !executing && index === turns.length - 1)) &&
                <LoaderCircle size={16} className="spinner" />}{turn.status}</p>}
              {turn.inspection && <InspectionCard report={turn.inspection.report} disabled={locked || pendingChanges || uploading}
                onRepair={() => repairInspection(turn.inspection!)} />}
              {turn.agent?.plan && !turn.agent.running && <AgentPlanCard plan={turn.agent.plan}
                disabled={locked || pendingChanges || uploading} onConfirm={plan => void execute(index, plan)}
                onCancel={() => update(index, previous => ({
                  ...previous, status: '已取消方案', agent: { ...previous.agent!, plan: undefined },
                }))} />}
              {turn.agent && (turn.agent.running || turn.agent.usage) && <section className="agent-timeline" aria-label="执行时间线">
                <div className="agent-timeline-header">
                  <h3>执行时间线</h3>
                  {turn.agent.usage && <span>共 {turn.agent.usage.steps} 步
                    {turn.agent.usage.totalTokens > 0 && ` · ${turn.agent.usage.totalTokens.toLocaleString()} tokens`}</span>}
                </div>
                <ol>{turn.agent.steps.map(step => <li key={step.id} data-status={step.status}>
                  {step.status === 'running' ? <LoaderCircle size={16} className="spinner" aria-label="运行中" />
                    : step.status === 'done' ? <Check size={16} aria-label="已完成" /> : <CircleAlert size={16} aria-label="出错" />}
                  <div><span>第 {step.step}/{turn.agent?.usage?.maxSteps ?? 10} 步</span> {step.summary}
                    {step.detail && <p>{step.detail}</p>}</div>
                </li>)}</ol>
              </section>}
              {!!turn.titles.length && <p className="chat-blocks">{turn.titles.join(' · ')}</p>}
              {turn.snapshotId && <button type="button" className="chat-restore" disabled={locked || pendingChanges || turn.restored}
                title="恢复到此次修改前的项目快照"
                onClick={async () => {
                  if (turn.snapshotId && await onRestore(turn.snapshotId)) update(index, previous => ({ ...previous, restored: true }))
                }}><Undo2 size={15} />{turn.restored ? '已撤回' : turn.agent ? '撤回整轮修改' : '撤回此次修改'}</button>}
            </div>
          </div>
        )) : historyReady && project ? (
          <div className="chat-empty">
            <span className="chat-glyph"><Sparkles size={24} strokeWidth={1.7} /></span>
            <h3>{project.blockOrder.length ? '想设计什么样的页面？' : '开始一篇新推送'}</h3>
            <p>{project.blockOrder.length ? '从风格、内容或一张图片开始。选中画布中的区块，可以继续精修。' : '输入主题、拖入 Word/PDF 或照片，直接开始生成'}</p>
          </div>
        ) : null}
      </div>
      <form className="composer-area" onSubmit={event => { event.preventDefault(); void submit() }}>
        {historyError && <div className="chat-notice">
          <p role="alert">{historyError}</p><button type="button" onClick={() => {
            setHistoryError('')
            setHistoryRetry(value => value + 1)
          }}>重试</button>
        </div>}
        {(notice || hasApiKey === false) && <div className="chat-notice">
          <p role="status">{missingApiKey}</p><button type="button" onClick={onSettings}>打开设置</button>
        </div>}
        <div className="composer" data-dragging={dragging} onDragOver={event => {
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          if (!locked) setDragging(true)
        }} onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
        }} onDrop={event => {
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          setDragging(false)
          void upload(Array.from(event.dataTransfer.files))
        }}>
          {context && <span className="context-chip"><span>{context.label}</span><button type="button" aria-label="移除区块上下文"
            disabled={locked} onClick={onGlobal}><X size={15} /></button></span>}
          {!!attachments.length && project && <div className="composer-attachments" aria-label="已附加图片">
            {attachments.map(asset => (
              <div className="attachment" key={asset.id}>
                <img src={assetUrl(project.id, asset)} alt={asset.caption || asset.originalName} />
                <Caption asset={asset} disabled={locked} onCaption={onCaption} />
                <button type="button" className="icon-button" aria-label={`移除 ${asset.originalName}`} disabled={locked} onClick={() => toggleAttachment(asset.id)}><X size={16} /></button>
              </div>
            ))}
          </div>}
          {!!documents.length && <div className="composer-attachments" aria-label="已附加文档">
            {documents.map(document => <span className="context-chip" key={document.id}>
              <FileText size={15} aria-hidden="true" />
              <span title={document.originalName}>{document.originalName} · {document.charCount.toLocaleString('zh-CN')} 字{document.truncated ? '（已截断）' : ''}</span>
              <button type="button" aria-label={`移除 ${document.originalName}`} disabled={locked}
                onClick={() => setDocuments(previous => previous.filter(item => item.id !== document.id))}><X size={15} /></button>
            </span>)}
          </div>}
          {uploadError && <p className="form-error" role="alert">{uploadError}</p>}
          <textarea ref={composer} rows={3} value={draft} maxLength={20_000} aria-label="编辑指令" readOnly={busy}
            placeholder={context ? '描述这个区块要怎么改…' : '例如，极简杂志风，留白多一点，带点复古胶片感…'}
            onChange={event => setDraft(event.target.value)} onPaste={event => {
              const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
              if (!files.length) return
              event.preventDefault()
              void upload(files)
            }} onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void submit()
              }
            }} />
          <input type="file" ref={picker} accept="image/*" multiple hidden onChange={event => {
            void upload(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }} />
          <input type="file" ref={documentPicker} accept={documentExtensions.join(',')} multiple hidden onChange={event => {
            void upload(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }} />
          <div className="composer-footer">
            <div className="mode-switch agent-mode" role="group" aria-label="AI 对话模式">
              <button type="button" aria-pressed={!agentMode} disabled={busy} onClick={() => setAgentMode(false)}>快速</button>
              <button type="button" aria-pressed={agentMode} disabled={busy} onClick={() => setAgentMode(true)}>Agent</button>
            </div>
            <button type="button" className="tool-button" disabled={locked || uploading} onClick={() => picker.current?.click()}>
              {uploading ? <LoaderCircle size={16} className="spinner" /> : <ImagePlus size={16} />}{uploading ? '上传中…' : '上传图片'}
            </button>
            <button type="button" className="tool-button" disabled={locked || uploading || !project} onClick={() => documentPicker.current?.click()}>
              <FileText size={16} />上传文件
            </button>
            <div className="gallery-anchor" ref={gallery}>
              <button type="button" className="tool-button" disabled={!project} aria-expanded={galleryOpen} onClick={() => setGalleryOpen(open => !open)}>
                <Images size={16} />图库 ({assets.length})
              </button>
              {galleryOpen && project && <section className="studio-popover gallery-popover" aria-label="项目图库">
                <header><h3>项目图库</h3><button className="icon-button" type="button" aria-label="关闭图库" onClick={() => setGalleryOpen(false)}><X size={17} /></button></header>
                {assets.length ? <div className="gallery-assets">{assets.map(asset => (
                  <div className="gallery-row" key={asset.id}>
                    <button type="button" className="thumbnail" aria-label={`附加 ${asset.originalName}`} aria-pressed={attachedIds.includes(asset.id)}
                      disabled={locked} onClick={() => toggleAttachment(asset.id)}>
                      <img src={assetUrl(project.id, asset)} alt={asset.caption || asset.originalName} loading="lazy" />
                    </button>
                    <div className="gallery-details"><strong title={asset.originalName}>{asset.originalName}</strong>
                      <Caption asset={asset} disabled={locked} onCaption={onCaption} />
                    </div>
                  </div>
                ))}</div> : <p className="muted">上传的图片会显示在这里。</p>}
              </section>}
            </div>
            {!context && !agentMode && <label className="append-toggle" title="保留当前区块，在页面末尾追加"><input type="checkbox" checked={append} disabled={locked} onChange={event => setAppend(event.target.checked)} />追加</label>}
            {agentMode && <div className="composer-utilities" role="group" aria-label="页面工具">
              <button type="button" className="icon-button" aria-label="自检当前页" title="自检当前页" disabled={locked || !historyReady || pendingChanges || uploading}
                onClick={() => void runUtility('inspect')}><ClipboardCheck size={16} /></button>
              <button type="button" className="icon-button" aria-label="自动配图" title="自动配图" disabled={locked || !historyReady || pendingChanges || uploading}
                onClick={() => void runUtility('match')}><Images size={16} /></button>
            </div>}
            {busy ? <button type="button" className="button send-button" aria-label="停止" title="停止"
              disabled={utilityRunning === 'match'} onClick={() => active.current?.abort()}><Square size={14} /></button>
              : <button className="primary-button send-button" aria-label="发送指令"
                disabled={locked || !historyReady || pendingChanges || uploading || (!draft.trim() && !documents.length && !attachments.length)}><ArrowUp size={18} /></button>}
          </div>
        </div>
      </form>
    </aside>
  )
}

function InspectionCard({ report: { layout, content }, disabled, onRepair }: {
  report: InspectionReport
  disabled: boolean
  onRepair: () => void
}) {
  const groups = new Map<string, LayoutIssue[]>()
  for (const issue of layout.issues) {
    const group = groups.get(issue.blockId) ?? []
    group.push(issue)
    groups.set(issue.blockId, group)
  }
  const issueCount = layout.issueCount + (content?.issueCount ?? 0)
  return <section className="inspection-card" aria-label="自检报告">
    <h3>自检报告</h3>
    <p role="status">{layout.blockCount} 个区块 · {layout.totalHeight} px · {issueCount ? `发现 ${issueCount} 项问题` : '未发现排版或内容问题'}</p>
    {layout.issueCount > 0 && <div>
      <h4>排版自检</h4>
      {[...groups].map(([id, issues]) => <div key={id}>
        <strong>{issues[0].blockTitle}</strong>
        <ul>{issues.map((issue, index) => <li key={index}>{issue.severity === 'error' ? '错误 · ' : '提示 · '}{issue.message}</li>)}</ul>
      </div>)}
    </div>}
    <div>
      <h4>内容核对</h4>
      <p>{content?.summary ?? '添加来源文档后可核对内容。'}</p>
      {!!content?.missingNumbers.length && <p>缺少数字事实 · {content.missingNumbers.join('、')}</p>}
      {!!content?.omittedSections.length && <ul>{content.omittedSections.map(({ source, excerpt }, index) =>
        <li key={index}>{source} · 「{excerpt}」</li>)}</ul>}
    </div>
    {issueCount > 0 && <button type="button" className="button" disabled={disabled} onClick={onRepair}>
      <Sparkles size={15} />让 Agent 自动修复
    </button>}
  </section>
}

function Caption({ asset, disabled, onCaption }: { asset: Asset; disabled: boolean; onCaption: Props['onCaption'] }) {
  const [caption, setCaption] = useState(asset.caption ?? '')
  useEffect(() => setCaption(asset.caption ?? ''), [asset.caption])
  return <input className="caption-input" aria-label={`${asset.originalName} 的描述`} placeholder="添加图片描述" maxLength={300}
    value={caption} disabled={disabled} onChange={event => setCaption(event.currentTarget.value)} onKeyDown={event => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.currentTarget.blur()
      }
    }} onBlur={() => { if (caption !== (asset.caption ?? '')) onCaption(asset, caption) }} />
}
