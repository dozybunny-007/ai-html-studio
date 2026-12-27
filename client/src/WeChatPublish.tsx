import { MessageCircle, X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { Project } from '../../shared/types'
import { apiFetch, projectPath } from './api'

type Mode = 'rich-html' | 'image-slices'
type Tab = 'copy' | 'draft'
type Credentials = { appId: string; appSecret: string }
type CopyResult = { html: string; plainText: string; imageCount: number }
type DraftResult = { mediaId: string; uploadedImages: number; title: string }
const configKey = 'studio-wechat-config'

function readCredentials(): Credentials {
  try {
    const stored = JSON.parse(localStorage.getItem(configKey) ?? 'null')
    if (typeof stored?.appId === 'string' && typeof stored.appSecret === 'string') return stored
  } catch { /* The dialog can still take credentials for this session. */ }
  return { appId: '', appSecret: '' }
}

class PublishError extends Error {
  constructor(message: string, readonly code?: number, readonly ip?: string) { super(message) }
}

async function copyRichText(request: Promise<CopyResult>) {
  if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    // Start the write in the click gesture even while Chromium generates the HTML.
    const html = request.then(value => new Blob([value.html], { type: 'text/html' }))
    const text = request.then(value => new Blob([value.plainText], { type: 'text/plain' }))
    void Promise.allSettled([html, text])
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': text })])
      return await request
    } catch { /* Use the copy event when the async clipboard is unavailable. */ }
  }
  const result = await request
  let wrote = false
  const write = (event: ClipboardEvent) => {
    if (!event.clipboardData) return
    event.preventDefault()
    event.clipboardData.setData('text/html', result.html)
    event.clipboardData.setData('text/plain', result.plainText)
    wrote = true
  }
  document.addEventListener('copy', write)
  try {
    if (!document.execCommand('copy') || !wrote) throw new Error('浏览器无法写入剪贴板，请允许此页面访问剪贴板后重试。')
  } finally {
    document.removeEventListener('copy', write)
  }
  return result
}

function WeChatLink() {
  return <a href="https://mp.weixin.qq.com/" target="_blank" rel="noreferrer">打开微信公众号后台 ↗</a>
}

export function WeChatPublish({ project, disabled }: { project: Project; disabled: boolean }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="button header-button" disabled={disabled} aria-haspopup="dialog"
      onClick={() => setOpen(true)}><MessageCircle size={17} />公众号</button>
    {open && <PublishDialog project={project} onClose={() => setOpen(false)} />}
  </>
}

function PublishDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const tabs = useRef<Partial<Record<Tab, HTMLButtonElement>>>({})
  const id = useId()
  const [tab, setTab] = useState<Tab>('copy')
  const [mode, setMode] = useState<Record<Tab, Mode>>({ copy: 'rich-html', draft: 'image-slices' })
  const [scale, setScale] = useState<2 | 3>(2)
  const [credentials, setCredentials] = useState(readCredentials)
  const [storageError, setStorageError] = useState(false)
  const [title, setTitle] = useState(project.title)
  const [author, setAuthor] = useState('')
  const [digest, setDigest] = useState('')
  const [coverAssetId, setCoverAssetId] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState<CopyResult>()
  const [draft, setDraft] = useState<DraftResult>()
  const [error, setError] = useState<PublishError>()

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  function changeTab(next: Tab) {
    setTab(next)
    setError(undefined)
    tabs.current[next]?.focus()
  }

  function changeCredentials(key: keyof Credentials, value: string) {
    const next = { ...credentials, [key]: value }
    setCredentials(next)
    try {
      localStorage.setItem(configKey, JSON.stringify(next))
      setStorageError(false)
    } catch { setStorageError(true) }
  }

  async function publish() {
    setBusy(true)
    setCopied(undefined)
    setDraft(undefined)
    setError(undefined)
    const selected = mode[tab]
    async function request<T>(action: string, body: unknown, auth?: Credentials): Promise<T> {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (auth) {
        const { appId, appSecret } = auth
        if (!appId.trim() || !appSecret.trim() || /[^\x21-\x7e]/.test(appId.trim() + appSecret.trim())) {
          throw new Error('请填写有效的 AppID 和 AppSecret，凭据中不能有空格或换行。')
        }
        headers['X-WeChat-AppId'] = appId.trim()
        headers['X-WeChat-AppSecret'] = appSecret.trim()
      }
      const response = await apiFetch(`${projectPath(project.id)}/wechat/${action}`, {
        method: 'POST', headers, body: JSON.stringify(body),
      })
      if (!response.ok) {
        const result = await response.json().catch(() => ({}))
        throw new PublishError(result.error ?? `发布请求失败（${response.status}）`, result.code, result.ip)
      }
      return response.json()
    }

    try {
      if (tab === 'copy') {
        setCopied(await copyRichText(request<CopyResult>('copy-html', { mode: selected, scale })))
      } else {
        setDraft(await request<DraftResult>('draft', {
          title, author, digest, contentMode: selected, coverAssetId: coverAssetId || undefined, scale,
        }, credentials))
      }
    } catch (error) {
      setError(error instanceof PublishError ? error
        : new PublishError(error instanceof Error ? error.message : '操作失败，请重试。'))
    } finally { setBusy(false) }
  }

  return <dialog ref={dialog} className="studio-dialog wechat-dialog" aria-labelledby={`${id}-title`}
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}>
    <header><h2 id={`${id}-title`}>发布到微信公众号</h2>
      <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button>
    </header>
    <div className="wechat-tabs" role="tablist" aria-label="发布方式">
      {(['copy', 'draft'] as const).map(key => <button key={key} type="button"
        ref={element => { if (element) tabs.current[key] = element }}
        role="tab" id={`${id}-${key}`} aria-controls={`${id}-panel`} aria-selected={tab === key}
        tabIndex={tab === key ? 0 : -1} disabled={busy} onClick={() => changeTab(key)}
        onKeyDown={event => {
          if (!busy && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            event.preventDefault()
            changeTab(event.key === 'Home' ? 'copy' : event.key === 'End' ? 'draft' : key === 'copy' ? 'draft' : 'copy')
          }
        }}>
        {key === 'copy' ? <>一键复制<small>个人号 / 认证号通用</small></>
          : <>直推草稿箱<small>已认证公众号</small></>}
      </button>)}
    </div>
    <form id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}`} aria-busy={busy}
      onSubmit={event => { event.preventDefault(); if (!busy) void publish() }}>
      {tab === 'copy' ? <p className="muted">无需认证或 IP 白名单。复制后打开微信公众号后台，新建图文并按 Cmd/Ctrl+V 粘贴。</p> : <>
        <div className="wechat-fields">
          <label>AppID<input value={credentials.appId} autoComplete="off" required disabled={busy}
            onChange={event => changeCredentials('appId', event.target.value)} /></label>
          <label>AppSecret<input type="password" value={credentials.appSecret} autoComplete="off" required disabled={busy}
            onChange={event => changeCredentials('appSecret', event.target.value)} /></label>
        </div>
        <p className="muted">AppID 与 AppSecret 仅保存在当前浏览器本地，服务器绝不存储或记录。</p>
        {storageError && <p className="form-error" role="status">浏览器禁用了本地存储，凭据仅在当前弹窗有效。</p>}
        <label>标题<input value={title} required maxLength={120} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>
        <div className="wechat-fields">
          <label>作者（可选）<input value={author} maxLength={16} disabled={busy} onChange={event => setAuthor(event.target.value)} /></label>
          <label>封面<select value={coverAssetId} disabled={busy} onChange={event => setCoverAssetId(event.target.value)}>
            <option value="">自动截取画布开头</option>
            {project.assets.map(asset => <option value={asset.id} key={asset.id}>{asset.originalName}</option>)}
          </select></label>
        </div>
        <label>摘要（可选）<textarea value={digest} maxLength={120} rows={2} disabled={busy} onChange={event => setDigest(event.target.value)} /></label>
      </>}
      <fieldset className="wechat-options" disabled={busy}>
        <legend>正文模式</legend>
        <label><input type="radio" name={`${id}-mode`} checked={mode[tab] === 'rich-html'}
          onChange={() => setMode({ ...mode, [tab]: 'rich-html' })} />
          <span>可编辑富文本<small>文字可编辑、可搜索</small></span></label>
        <label><input type="radio" name={`${id}-mode`} checked={mode[tab] === 'image-slices'}
          onChange={() => setMode({ ...mode, [tab]: 'image-slices' })} />
          <span>{tab === 'copy' ? '高清分图拼版' : '高清分图 100% 还原'}<small>按画布裁切线拼接，像素级还原版式</small></span></label>
      </fieldset>
      {mode[tab] === 'image-slices' && <label className="wechat-scale">分图倍率
        <select value={scale} disabled={busy} onChange={event => setScale(event.target.value === '3' ? 3 : 2)}>
          <option value="2">2×</option><option value="3">3×</option>
        </select></label>}
      {busy && <p role="status">{tab === 'copy' ? '正在生成并复制正文…' : '正在渲染文章、上传图片并创建草稿…'}</p>}
      {error && <div className="wechat-feedback form-error" role="alert">
        <p>{error.ip ? <>{error.message.split(error.ip)[0]}<strong>{error.ip}</strong>{error.message.split(error.ip)[1]}</> : error.message}</p>
        {error.code === 48001 && <button type="button" className="button" onClick={() => changeTab('copy')}>切换到一键复制</button>}
      </div>}
      {tab === 'copy' && copied && <div className="wechat-feedback" role="status">
        <p>已复制正文{copied.imageCount > 0 ? `，包含 ${copied.imageCount} 张图片` : ''}。</p><WeChatLink />
      </div>}
      {tab === 'draft' && draft && <div className="wechat-feedback" role="status">
        <p>《{draft.title}》已推送到草稿箱。</p><p>草稿编号 <code>{draft.mediaId}</code></p><WeChatLink />
      </div>}
      <footer><button type="submit" className="primary-button" disabled={busy}>
        {tab === 'copy' ? '复制到剪贴板' : '推送到公众号草稿箱'}
      </button></footer>
    </form>
  </dialog>
}
