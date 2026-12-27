import { Check, ChevronDown, ChevronRight, CodeXml, FolderClosed, PenLine, Plus, Settings2, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { projectFolderId, type Folder, type Project } from '../../shared/types'

export function NameEditor({ label, initial, onSave, onClose }: {
  label: string
  initial: string
  onSave: (name: string) => Promise<boolean>
  onClose: () => void
}) {
  const [name, setName] = useState(initial)
  const [saving, setSaving] = useState(false)

  return <form className="name-editor" onSubmit={async event => {
    event.preventDefault()
    if (saving || !name.trim()) return
    setSaving(true)
    if (await onSave(name.trim())) onClose()
    else setSaving(false)
  }} onKeyDown={event => {
    if (event.key === 'Escape' && !saving) {
      event.stopPropagation()
      onClose()
    }
  }}>
    <input autoFocus onFocus={event => event.currentTarget.select()} aria-label={label}
      placeholder={label} maxLength={120} value={name} readOnly={saving} onChange={event => setName(event.target.value)} />
    <button className="icon-button" aria-label="保存名称" disabled={saving || !name.trim()}><Check size={15} /></button>
  </form>
}

interface Props {
  folders: Folder[]
  projects: Project[]
  selectedId?: string
  runningId?: string
  disabled: boolean
  model: string
  onSelect: (id: string) => void
  onCreate: (folderId: string) => Promise<boolean>
  onRename: (id: string, name: string) => Promise<boolean>
  onRemove: (id: string) => Promise<boolean>
  onFolder: (method: 'POST' | 'PATCH' | 'DELETE', id?: string, name?: string) => Promise<boolean>
  onSettings: () => void
}

const collapsedKey = 'studio-collapsed-folders'

export function Sidebar({ folders, projects, selectedId, runningId, disabled, model, onSelect, onCreate,
  onRename, onRemove, onFolder, onSettings }: Props) {
  const [collapsed, setCollapsed] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(collapsedKey) ?? '[]')
      return Array.isArray(saved) ? saved.filter(item => typeof item === 'string') : []
    } catch {
      return []
    }
  })
  const [editing, setEditing] = useState<{ kind: 'create' | 'folder' | 'project'; id?: string }>()
  const [working, setWorking] = useState(false)
  const locked = disabled || working

  function setExpanded(id: string, expanded: boolean) {
    const next = expanded ? collapsed.filter(item => item !== id) : [...collapsed, id]
    setCollapsed(next)
    localStorage.setItem(collapsedKey, JSON.stringify(next))
  }

  async function run(action: () => Promise<boolean>) {
    setWorking(true)
    try { return await action() }
    finally { setWorking(false) }
  }

  return <aside className="sidebar" aria-label="工作区侧栏">
    <header className="sidebar-header">
      <div className="brand"><span className="brand-mark"><CodeXml size={17} strokeWidth={2.3} /></span><h1>AI HTML Studio</h1></div>
      <button className="icon-button" aria-label="新建分类" title="新建分类" disabled={locked} onClick={() => setEditing({ kind: 'create' })}><Plus size={17} /></button>
    </header>
    <nav className="sidebar-tree" aria-label="分类与推送">
      {editing?.kind === 'create' && <NameEditor label="分类名称" initial=""
        onSave={name => run(() => onFolder('POST', undefined, name))} onClose={() => setEditing(undefined)} />}
      {folders.map(folder => {
        const expanded = !collapsed.includes(folder.id)
        return <section className="sidebar-folder" key={folder.id}>
          <div className="tree-row folder-row">
            {editing?.kind === 'folder' && editing.id === folder.id ? <NameEditor label="分类名称" initial={folder.name}
              onSave={name => run(() => onFolder('PATCH', folder.id, name))} onClose={() => setEditing(undefined)} /> : <>
              <button className="tree-label" aria-expanded={expanded} title={folder.name} onClick={() => setExpanded(folder.id, !expanded)}>
                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <FolderClosed size={15} /><span className="project-name">{folder.name}</span>
              </button>
              <div className="tree-actions">
                <button className="icon-button" aria-label="在此分类下新建推送" title="新建推送" disabled={locked}
                  onClick={() => { setExpanded(folder.id, true); void run(() => onCreate(folder.id)) }}><Plus size={15} /></button>
                <button className="icon-button" aria-label={`重命名分类 ${folder.name}`} title="重命名分类"
                  disabled={locked} onClick={() => setEditing({ kind: 'folder', id: folder.id })}><PenLine size={13} /></button>
                <button className="icon-button tree-delete" aria-label={`删除分类 ${folder.name}`} title={folders.length === 1 ? '至少保留一个分类' : '删除分类'}
                  disabled={locked || folders.length === 1} onClick={() => {
                    if (window.confirm(`删除「${folder.name}」？此分类下的推送将移到其他分类。`)) void run(() => onFolder('DELETE', folder.id))
                  }}><Trash2 size={13} /></button>
              </div>
            </>}
          </div>
          {expanded && <ul className="sidebar-threads">
            {projects.filter(project => projectFolderId(project, folders) === folder.id).map(project => (
              <li className="tree-row thread-row" key={project.id} data-active={project.id === selectedId}>
                {editing?.kind === 'project' && editing.id === project.id ? <NameEditor label="推送名称" initial={project.title}
                  onSave={name => run(() => onRename(project.id, name))} onClose={() => setEditing(undefined)} /> : <>
                  <button className="tree-label" aria-current={project.id === selectedId ? 'page' : undefined} title={project.title}
                    disabled={locked} onClick={() => onSelect(project.id)} onDoubleClick={() => setEditing({ kind: 'project', id: project.id })}>
                    {project.id === runningId && <span className="thread-running" aria-label="AI 正在运行" />}
                    <span className="project-name">{project.title}</span>
                  </button>
                  <div className="tree-actions">
                    <button className="icon-button" aria-label={`重命名推送 ${project.title}`} title="重命名推送" disabled={locked}
                      onClick={() => setEditing({ kind: 'project', id: project.id })}><PenLine size={13} /></button>
                    <button className="icon-button tree-delete" aria-label={`删除推送 ${project.title}`} title="删除推送" disabled={locked}
                      onClick={() => {
                        if (window.confirm(`确定要删除「${project.title}」吗？删除后无法恢复。`)) void run(() => onRemove(project.id))
                      }}><Trash2 size={13} /></button>
                  </div>
                </>}
              </li>
            ))}
          </ul>}
        </section>
      })}
    </nav>
    <footer className="sidebar-footer">
      <button type="button" onClick={onSettings}><Settings2 size={16} /><span>设置</span><span className="sidebar-model" title={model}>{model}</span></button>
    </footer>
  </aside>
}
