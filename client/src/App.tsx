import { PanelLeft, PenLine, ScanLine, Settings2, Undo2, X } from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { generationMode, type AIDone, type AIEvent, type AIRequest } from '../../shared/ai'
import { stylePresets } from '../../shared/presets'
import { projectFolderId, type Project, type ProjectState } from '../../shared/types'
import type { AgentDone, AgentEvent, AgentInput, AgentPlan } from '../../shared/agent'
import type { AssetMatchResponse } from '../../shared/inspection'
import { streamAgent } from './agent'
import { streamAI } from './ai'
import { api, prepareImage, readAIConfig, type ServerConfig } from './api'
import { Appearance } from './Appearance'
import { Canvas, type CanvasHandle, type Zoom } from './Canvas'
import { Conversation } from './Conversation'
import { ExportTools, useExport } from './ExportTools'
import { Settings } from './Settings'
import { Share } from './Share'
import { WeChatPublish } from './WeChatPublish'
import { NameEditor, Sidebar } from './Sidebar'
import { useProject } from './useProject'

const defaultChatWidth = 500
const chatWidthKey = 'studio-chat-width'

function clampChatWidth(width: number, workspaceWidth: number) {
  return Math.max(360, Math.min(width, 720, Math.floor(workspaceWidth * 0.55)))
}

export function App() {
  const [chatWidth, setChatWidth] = useState(() => {
    const saved = Number(localStorage.getItem(chatWidthKey))
    return saved > 0 && Number.isFinite(saved) ? saved : defaultChatWidth
  })
  const [resizingChat, setResizingChat] = useState(false)
  const chatDrag = useRef<{ pointerId: number; startX: number; startWidth: number; width: number } | null>(null)

  function finishChatResize(pointerId: number) {
    if (chatDrag.current?.pointerId !== pointerId) return
    const { width, startWidth } = chatDrag.current
    chatDrag.current = null
    setResizingChat(false)
    if (width !== startWidth) localStorage.setItem(chatWidthKey, String(width))
  }

  const studio = useProject()
  const exporter = useExport()
  const { state } = studio
  const project = state?.project
  const [zoom, setZoom] = useState<Zoom>('fit')
  const [sliceMode, setSliceMode] = useState(false)
  const [selection, setSelection] = useState<{ id: string | null; image: boolean }>({ id: null, image: false })
  const [contextId, setContextId] = useState<string | null>(null)
  const [preview, setPreview] = useState<ProjectState | null>(null)
  const [themePreview, setThemePreview] = useState<Project['themeVars'] | null>(null)
  const [aiRunning, setAIRunning] = useState(false)
  const [serverConfig, setServerConfig] = useState<ServerConfig | null>(null)
  const [localAI, setLocalAI] = useState(readAIConfig)
  const hasApiKey = localAI?.apiKey ? true : serverConfig &&
    serverConfig.hasServerApiKey && (!localAI || localAI.baseUrl === serverConfig.baseUrl)
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem('studio-sidebar-open') !== 'false')
  const [renamingId, setRenamingId] = useState<string>()
  const [focusNext, setFocusNext] = useState(false)
  const [chatBusy, setChatBusy] = useState(false)
  const folder = project && studio.folders.find(item => item.id === projectFolderId(project, studio.folders))
  const [settingsOpen, setSettingsOpen] = useState(false)
  const canvas = useRef<CanvasHandle>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const disabled = !project || studio.loading || sliceMode || aiRunning
  const selectedId = selection.id && project?.blockOrder.includes(selection.id) ? selection.id : null
  const contextIndex = contextId && project ? project.blockOrder.indexOf(contextId) : -1
  const context = contextIndex >= 0 && contextId && project
    ? { id: contextId, label: `@区块${contextIndex + 1}: ${project.blockTitles[contextId] ?? '区块'}` } : null

  useEffect(() => {
    let active = true
    api<ServerConfig>('/config').then(config => {
      if (active) {
        setServerConfig(config)
        exporter.applyConfig(config)
      }
    }).catch(() => {})
    return () => { active = false }
  }, [])

  function changeSelection(id: string | null, image: boolean) {
    setSelection({ id, image })
    setContextId(id)
  }

  function selectBlock(id: string) {
    changeSelection(id, false)
    canvas.current?.select(id)
  }

  function undo() {
    if (aiRunning || studio.loading || (!studio.canUndo && !studio.mutating)) return
    setSelection(previous => ({ id: previous.id, image: false }))
    void studio.mutate((_current, path) => api<ProjectState>(`${path}/undo`, 'POST'))
  }

  function toggleSidebar() {
    setSidebarOpen(open => !open)
  }

  useEffect(() => {
    localStorage.setItem('studio-sidebar-open', String(sidebarOpen))
  }, [sidebarOpen])

  useEffect(() => {
    if (!focusNext || studio.loading) return
    composer.current?.focus()
    setFocusNext(false)
  }, [focusNext, studio.loading])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || settingsOpen) return
      const key = event.key.toLowerCase()
      if (key === 'b') {
        event.preventDefault()
        toggleSidebar()
        return
      }
      if (key !== 'z') return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return
      event.preventDefault()
      undo()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  function resetWorkspace() {
    setRenamingId(undefined)
    exporter.clearError()
    changeSelection(null, false)
    setSliceMode(false)
    setThemePreview(null)
  }

  function reorder(operation: (order: string[]) => void) {
    if (disabled) return
    setSelection(previous => ({ id: previous.id, image: false }))
    void studio.mutate((current, path) => {
      const blockOrder = [...current.project.blockOrder]
      operation(blockOrder)
      return api<ProjectState>(`${path}/blocks-order`, 'PUT', { blockOrder })
    })
  }

  function move(id: string, offset: number) {
    reorder(order => {
      const index = order.indexOf(id)
      const destination = index + offset
      if (index < 0 || destination < 0 || destination >= order.length) return
      order.splice(index, 1)
      order.splice(destination, 0, id)
    })
  }

  async function addBlock(duplicateFrom?: string) {
    if (disabled) return
    let blockId: string | undefined
    const result = await studio.mutate(async (_current, path) => {
      const response = await api<ProjectState & { blockId: string }>(`${path}/blocks`, 'POST', { duplicateFrom })
      blockId = response.blockId
      return response
    })
    if (result && blockId) selectBlock(blockId)
  }

  function deleteBlock(id: string) {
    if (disabled) return
    if (id === selectedId) changeSelection(null, false)
    void studio.mutate((_current, path) => api<ProjectState>(`${path}/blocks/${id}`, 'DELETE'))
  }

  async function upload(files: File[]) {
    const uploaded = await Promise.all(files.map(async file => {
      let assetId: string | undefined
      const result = await studio.mutate(async (_current, path) => {
        if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} 超过 20 MB`)
        const response = await api<ProjectState & { assetId: string }>(`${path}/assets`, 'POST', await prepareImage(file))
        assetId = response.assetId
        return response
      })
      return result?.project.assets.find(asset => asset.id === assetId)
    }))
    return uploaded.filter(asset => asset !== undefined)
  }

  async function runAI(request: AIRequest, signal: AbortSignal, onEvent: (event: AIEvent) => void) {
    let result: AIDone | undefined
    let failure: unknown
    setAIRunning(true)
    try {
      await studio.mutate(async (current, path) => {
        const draft = structuredClone(current)
        if (request.kind === 'generate') {
          const preset = stylePresets.find(item => item.id === request.presetId)
          draft.project.themeVars = { ...draft.project.themeVars, ...preset?.themeVars }
          if (generationMode(request.prompt, request.mode, current.project.blockOrder.length) === 'replace') {
            draft.project.blockOrder = []
            draft.project.blockTitles = {}
            draft.blocks = {}
          }
        }
        try {
          result = await streamAI(path, request, signal, event => {
            if (event.event === 'theme') {
              draft.project.themeVars = event.data.themeVars
              if (draft.project.blockOrder.length) setPreview(structuredClone(draft))
            }
            if (event.event === 'block') {
              const { id, title, html } = event.data
              draft.project.blockOrder.push(id)
              draft.project.blockTitles[id] = title
              draft.blocks[id] = html
              setPreview(structuredClone(draft))
            }
            onEvent(event)
          })
          return result.state
        } catch (error) {
          if (!signal.aborted) throw error
          setPreview(null)
          return api<ProjectState>(path)
        }
      }, undefined, error => { failure = error })
      if (failure) throw failure
      return result
    } finally {
      setPreview(null)
      setAIRunning(false)
    }
  }

  async function runAgent(input: AgentInput & { plan: AgentPlan }, signal: AbortSignal, onEvent: (event: AgentEvent) => void) {
    let result: AgentDone | undefined
    let failure: unknown
    setAIRunning(true)
    setThemePreview(null)
    try {
      await studio.mutate(async (_current, path) => {
        try {
          result = await streamAgent(path, input, signal, event => {
            if (event.event === 'preview') setPreview(event.data)
            onEvent(event)
          })
          return result.state
        } catch (error) {
          if (!signal.aborted) throw error
          setPreview(null)
          return api<ProjectState>(path)
        }
      }, undefined, error => { failure = error })
      if (failure) throw failure
      return result
    } finally {
      setPreview(null)
      setAIRunning(false)
    }
  }

  async function autoMatch() {
    let result: AssetMatchResponse | undefined
    let failure: unknown
    const saved = await studio.mutate(async (_current, path) => {
      result = await api<AssetMatchResponse>(`${path}/assets/auto-match`, 'POST')
      return result.state
    }, undefined, error => { failure = error })
    if (failure) throw failure
    if (!saved || !result) throw new Error('配图未完成')
    return result
  }

  const exportTools = <ExportTools exporter={exporter} projectId={project?.id}
    disabled={studio.loading || aiRunning || !!studio.mutating} />
  const canvasState = preview ?? (state && themePreview
    ? { ...state, project: { ...state.project, themeVars: { ...state.project.themeVars, ...themePreview } } }
    : state)

  return (
    <div className="studio" data-sidebar-open={sidebarOpen}>
      {sidebarOpen && <Sidebar folders={studio.folders} projects={studio.projects} selectedId={project?.id}
        runningId={chatBusy || aiRunning ? project?.id : undefined} disabled={studio.loading || chatBusy || aiRunning}
        model={hasApiKey ? localAI?.model ?? serverConfig?.model ?? '未配置模型' : '未配置模型'}
        onSelect={id => {
          if (id === project?.id) return
          resetWorkspace()
          void studio.load(id)
        }} onCreate={async folderId => {
          const created = await studio.create(folderId)
          if (created) {
            resetWorkspace()
            setFocusNext(true)
          }
          return created
        }} onRename={studio.rename} onRemove={async id => {
          const removed = await studio.remove(id)
          if (removed && id === project?.id) resetWorkspace()
          return removed
        }} onFolder={studio.changeFolder} onSettings={() => setSettingsOpen(true)} />}
      <header className="topbar">
        <div className="project-area">
          <button type="button" className="icon-button" aria-label="收起/展开侧栏" aria-expanded={sidebarOpen}
            title="收起/展开侧栏 (Cmd/Ctrl+B)" onClick={toggleSidebar}><PanelLeft size={19} /></button>
          {project && folder && <div className="breadcrumb" aria-label="当前作品">
            <span className="project-name breadcrumb-folder" title={folder.name}>{folder.name}</span><span aria-hidden="true">/</span>
            {renamingId === project.id ? <NameEditor label="推送名称" initial={project.title}
              onSave={name => studio.rename(project.id, name)} onClose={() => setRenamingId(undefined)} />
              : <span className="project-name breadcrumb-title" title={project.title} onDoubleClick={() => {
                if (!studio.loading && !chatBusy && !aiRunning) setRenamingId(project.id)
              }}>{project.title}</span>}
          </div>}
        </div>
        <div className="mode-switch" role="group" aria-label="工作模式">
          <button aria-pressed={!sliceMode} onClick={() => setSliceMode(false)}><PenLine size={15} />编辑</button>
          <button aria-pressed={sliceMode} disabled={aiRunning || studio.loading || !project} onClick={() => {
            setSliceMode(true)
            changeSelection(null, false)
          }}><ScanLine size={15} />导出</button>
        </div>
        <div className="view-controls">
          <button className="button header-button" disabled={aiRunning || studio.loading || (!studio.canUndo && !studio.mutating)}
            title="撤销（Cmd/Ctrl+Z）" onClick={undo}><Undo2 size={17} />撤销</button>
          {project && <Appearance key={project.id} values={canvasState?.project.themeVars ?? project.themeVars}
            disabled={disabled} onPreview={setThemePreview} onChange={values => { void studio.changeTheme(values) }} />}
          {project && <WeChatPublish key={`wechat-${project.id}`} project={project} disabled={disabled || !!studio.mutating} />}
          {project && <Share key={`share-${project.id}`} projectId={project.id} disabled={disabled || !!studio.mutating} />}
          {!sidebarOpen && <button type="button" className="icon-button" aria-label="设置" title="设置"
            onClick={() => setSettingsOpen(true)}><Settings2 size={17} /></button>}
        </div>
      </header>
      <main className="workspace" data-resizing-chat={resizingChat}
        style={{ '--chat-width': `${chatWidth}px` } as CSSProperties}>
        <Conversation key={`conversation-${project?.id ?? 'empty'}`} context={context} composer={composer} project={project}
          disabled={disabled} pendingChanges={!!studio.mutating} hasApiKey={hasApiKey}
          onBusy={setChatBusy} onRename={studio.rename} onGlobal={() => setContextId(null)} onSettings={() => setSettingsOpen(true)} onRun={runAI} onExecute={runAgent}
          onAutoMatch={autoMatch} onUpload={upload} onCaption={(asset, caption) => {
            void studio.mutate((_current, path) => api<ProjectState>(`${path}/assets/${asset.id}`, 'PATCH', { caption }))
          }}
          onRestore={async snapshotId => {
            const restored = await studio.mutate((_current, path) =>
              api<ProjectState>(`${path}/snapshots/${encodeURIComponent(snapshotId)}/restore`, 'POST'))
            if (restored) changeSelection(null, false)
            return !!restored
          }} />
        <div className="chat-splitter" role="separator" aria-orientation="vertical" aria-label="调整对话区宽度"
          onPointerDown={event => {
            if (event.button !== 0 || chatDrag.current) return
            const startWidth = event.currentTarget.previousElementSibling!.getBoundingClientRect().width
            event.currentTarget.setPointerCapture(event.pointerId)
            chatDrag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth, width: startWidth }
            setResizingChat(true)
          }}
          onPointerMove={event => {
            const drag = chatDrag.current
            if (drag?.pointerId !== event.pointerId) return
            drag.width = clampChatWidth(Math.round(drag.startWidth + event.clientX - drag.startX), event.currentTarget.parentElement!.clientWidth)
            setChatWidth(drag.width)
          }}
          onPointerUp={event => finishChatResize(event.pointerId)}
          onLostPointerCapture={event => finishChatResize(event.pointerId)}
          onDoubleClick={() => {
            localStorage.removeItem(chatWidthKey)
            setChatWidth(defaultChatWidth)
          }} />
        {canvasState ? <Canvas key={`canvas-${canvasState.project.id}`} ref={canvas} state={canvasState} selectedId={selectedId}
          imageSelected={!!selectedId && selection.image}
          disabled={disabled || !!studio.mutating} readOnly={aiRunning || studio.loading} sliceDisabled={studio.loading || aiRunning || !!studio.mutating || !!exporter.busy}
          exportTools={exportTools} onSliceLines={sliceLines => {
            void studio.mutate((_current, path) => api<ProjectState>(path, 'PATCH', { sliceLines }))
          }}
          zoom={zoom} onZoom={setZoom} sliceMode={sliceMode} onSelect={changeSelection} onCommit={(id, html) => { void studio.commit(id, html) }}
          onClearSelection={() => changeSelection(null, false)} onUndo={undo} onMove={move} onDuplicate={id => void addBlock(id)} onDelete={deleteBlock} onAI={id => {
            setContextId(id)
            composer.current?.focus()
          }} onUpload={upload} onCloseImage={() => setSelection(previous => ({ ...previous, image: false }))} onAdd={() => void addBlock()} /> : (
          <section className="canvas-panel canvas-loading"><p>{studio.loading ? '正在加载画布…' : '创建项目后即可编辑画布。'}</p></section>
        )}
      </main>
      {settingsOpen && <Settings onClose={() => setSettingsOpen(false)} onSaved={setLocalAI} />}
      {studio.error && <div className="notice" role="alert">
        <span>{studio.error}</span><button aria-label="关闭提示" onClick={() => studio.setError('')}><X size={16} /></button>
      </div>}
    </div>
  )
}
