import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Response } from 'express'
import type { Page } from 'puppeteer-core'
import { projectAssetPath } from '../../shared/render.js'
import type { ProjectState } from '../../shared/types.js'
import { capturePng, mimeTypes, pngIntervals, withRender } from './export.js'
import { assetsPath, HttpError } from './store.js'
import { compileWeChatHtml, seamlessWeChatHtml } from './wechat-html.js'

type Mode = 'rich-html' | 'image-slices'
type Image = { bytes: Buffer; mime: string }
type Options = { mode: Mode; scale: 2 | 3; lines: number[] }
const MB = 1024 * 1024
const maxImages = 64
const maxCopyBytes = 24 * MB

export class WeChatError extends HttpError {
  constructor(readonly code: number, message: string, readonly ip?: string) {
    super(502, message)
  }
}

function apiError(code: number, message: unknown) {
  if (code === 40164) {
    const ip = typeof message === 'string'
      ? message.match(/\b(?:invalid ip|ip)\s*[:：]?\s*(\d{1,3}(?:\.\d{1,3}){3}|[\da-f]*:[\da-f:]+)\b/i)?.[1]
      : undefined
    return new WeChatError(code, `服务器 IP 不在微信公众号白名单中。请在「公众号后台 → 设置与开发 → 基本配置 → IP 白名单」中添加${ip ? ` ${ip}` : '服务器出口 IP'}后重试。`, ip)
  }
  if (code === 48001) return new WeChatError(code, '当前公众号暂未开通草稿箱或素材 API 权限，个人未认证订阅号常见此限制。请使用「一键复制到公众号」。')
  if ([40001, 40013, 40125].includes(code)) return new WeChatError(code, 'AppID 或 AppSecret 无效，请核对后重试。')
  return new WeChatError(code, `微信接口返回错误（${code}），请检查公众号配置、图片大小和文章内容后重试。`)
}

async function wechatApi(endpoint: string, params: Record<string, string>, signal: AbortSignal, body?: FormData | string) {
  let response: globalThis.Response
  let result: Record<string, unknown>
  try {
    const url = new URL(`/cgi-bin/${endpoint}`, process.env.WECHAT_API_BASE || 'https://api.weixin.qq.com')
    url.search = new URLSearchParams(params).toString()
    response = await fetch(url, {
      method: body ? 'POST' : 'GET', body, redirect: 'error',
      headers: typeof body === 'string' ? { 'Content-Type': 'application/json' } : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    })
    result = await response.json()
  } catch {
    // Fetch errors may include a credential-bearing request URL.
    throw new HttpError(502, '无法连接微信接口或响应超时，请稍后重试。')
  }
  if (!result || typeof result !== 'object') throw new HttpError(502, '微信接口返回了无效响应。')
  if (typeof result.errcode === 'number' && result.errcode !== 0) throw apiError(result.errcode, result.errmsg)
  if (!response.ok) throw new HttpError(502, '微信接口请求失败，请稍后重试。')
  return result
}

function requiredField(value: unknown, message: string) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(502, message)
  return value
}

async function uploadImage(image: Image, token: string, signal: AbortSignal, cover = false) {
  const form = new FormData()
  form.append('media', new Blob([new Uint8Array(image.bytes)], { type: image.mime }),
    image.mime === 'image/jpeg' ? 'image.jpg' : 'image.png')
  const params = { access_token: token }
  if (cover) {
    const result = await wechatApi('material/add_material', { ...params, type: 'image' }, signal, form)
    return requiredField(result.media_id, '微信未返回封面素材编号。')
  }
  const result = await wechatApi('media/uploadimg', params, signal, form)
  const source = requiredField(result.url, '微信未返回正文图片地址。')
  const url = URL.canParse(source) ? new URL(source) : undefined
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.hostname !== 'mmbiz.qpic.cn' ||
      url.username || url.password || url.port || /["'\\\s]/.test(source)) {
    throw new HttpError(502, '微信返回的正文图片地址无效。')
  }
  url.protocol = 'https:'
  return url.href
}

const png = (bytes: Buffer): Image => ({ bytes, mime: 'image/png' })
const dataUri = ({ mime, bytes }: Image) => `data:${mime};base64,${bytes.toString('base64')}`

async function readImage(state: ProjectState, source: string): Promise<Image> {
  if (source.startsWith('data:')) {
    const comma = source.indexOf(',')
    return { mime: source.slice(5, comma).split(';')[0], bytes: Buffer.from(source.slice(comma + 1), 'base64') }
  }
  const asset = state.project.assets.find(item => projectAssetPath(state.project.id, item.filename) === source)
  if (!asset) throw new HttpError(400, '找不到项目图片素材。')
  const mime = mimeTypes[asset.filename.split('.').at(-1)!]
  if (!mime) throw new HttpError(400, '项目包含无法发布的图片格式。')
  return { mime, bytes: await readFile(join(assetsPath(state.project.id), asset.filename)) }
}

async function wechatImage(page: Page, image: Image): Promise<Image> {
  const preserve = (image.mime === 'image/png' && image.bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
    (image.mime === 'image/jpeg' && image.bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')))
  const encoded = await page.evaluate(async ({ source, preserve, scale }) => {
    const image = new Image()
    image.src = source
    try { await image.decode() } catch { return null }
    if (!image.naturalWidth || !image.naturalHeight) return null
    if (preserve) return ''
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth * scale
    canvas.height = image.naturalHeight * scale
    if (canvas.width > 16000 || canvas.height > 16000 || canvas.width * canvas.height > 32_000_000) return null
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png').split(',')[1] || null
  }, { source: dataUri(image), preserve, scale: image.mime === 'image/svg+xml' ? 2 : 1 })
  if (encoded === null) throw new HttpError(400, '项目图片无法解码或尺寸过大，请更换图片。')
  return preserve ? image : png(Buffer.from(encoded, 'base64'))
}

async function prepare(res: Response, port: number, state: ProjectState, options: Options, draft?: { coverAssetId?: string }) {
  const { mode, scale, lines } = options
  const { canvasWidth, title, id, assets } = state.project
  const coverAsset = draft?.coverAssetId && assets.find(asset => asset.id === draft.coverAssetId)
  if (draft?.coverAssetId && !coverAsset) throw new HttpError(400, '找不到所选封面素材。')
  return withRender(res, port, state, mode === 'image-slices' ? scale : 2, async (page, height, cdp) => {
    const bodyImages = new Map<string, Image>()
    let bytes = 0
    function addImage(key: string, image: Image) {
      bytes += image.bytes.length
      if (bytes > maxCopyBytes || bodyImages.size >= maxImages) {
        throw new HttpError(400, '公众号正文图片总量过大，请减少图片、降低分图倍率或分篇发布。')
      }
      if (draft && image.bytes.length > MB) {
        throw new HttpError(400, '微信正文图片须小于或等于 1 MB，请减小素材体积、添加裁切线或降低分图倍率。')
      }
      bodyImages.set(key, image)
    }

    let cover: Image | undefined
    if (coverAsset) cover = await wechatImage(page, await readImage(state, projectAssetPath(id, coverAsset.filename)))
    if (mode === 'image-slices') {
      const intervals = pngIntervals(lines, height, scale)
      if (intervals.length > maxImages || height * canvasWidth * scale ** 2 > 100_000_000) {
        throw new HttpError(400, '公众号分图数量或总像素过大，请降低倍率或缩短文章。')
      }
      // A 3× article uses a separate 2× cover capture.
      if (draft && !cover && scale === 3) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: canvasWidth, height: Math.min(height, 4096), deviceScaleFactor: 2, mobile: false,
        })
        cover = png(await capturePng(cdp, canvasWidth, { start: 0, end: intervals[0].end }))
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: canvasWidth, height: Math.min(height, 4096), deviceScaleFactor: scale, mobile: false,
        })
      }
      for (const [index, interval] of intervals.entries()) {
        const image = png(await capturePng(cdp, canvasWidth, interval))
        addImage(String(index), image)
        if (draft && !cover) cover = image
      }
      const plainText = draft ? title
        : await page.$eval('main#studio-content', node => node.innerText.trim()) || title
      return { cover, bodyImages, plainText, imageCount: bodyImages.size,
        html: (urls: Map<string, string>, onImage?: (url: string) => void) => seamlessWeChatHtml([...urls.values()], onImage) }
    }

    const article = await compileWeChatHtml(page, state.project)
    if (draft && !cover) {
      cover = png(await capturePng(cdp, canvasWidth, { start: 0, end: Math.min(height, 520) }))
    }
    for (const source of article.references) {
      const image = await readImage(state, source)
      addImage(source, draft ? await wechatImage(page, image) : image)
    }
    return { ...article, cover, bodyImages }
  })
}

export async function copyWeChat(res: Response, port: number, state: ProjectState, options: Options) {
  const article = await prepare(res, port, state, options)
  if (!article || res.destroyed) return
  const urls = new Map([...article.bodyImages].map(([key, image]) => [key, dataUri(image)]))
  let characters = 0
  const html = article.html(urls, url => {
    characters += url.length
    if (characters > maxCopyBytes * 4 / 3) {
      throw new HttpError(400, '复制内容中的图片总量过大，请减少重复图片或分篇复制。')
    }
  })
  res.json({ html, plainText: article.plainText, imageCount: article.imageCount, mode: options.mode })
}

export async function draftWeChat(
  res: Response, port: number, state: ProjectState, options: Options,
  { appId, appSecret }: { appId: string; appSecret: string },
  { title, author, digest, coverAssetId }: { title: string; author: string; digest: string; coverAssetId?: string },
) {
  const abort = new AbortController()
  const close = () => abort.abort()
  res.once('close', close)
  try {
    const credentials = await wechatApi('token', {
      grant_type: 'client_credential', appid: appId, secret: appSecret,
    }, abort.signal)
    const token = requiredField(credentials.access_token, '微信未返回访问令牌。')
    const article = await prepare(res, port, state, options, { coverAssetId })
    if (!article?.cover || res.destroyed) return
    if (article.cover.bytes.length > 2 * MB) throw new HttpError(400, '封面图片须小于或等于 2 MB，请选择体积较小的封面素材。')
    const cover = await uploadImage(article.cover, token, abort.signal, true)
    const urls = new Map<string, string>()
    for (const [key, image] of article.bodyImages) urls.set(key, await uploadImage(image, token, abort.signal))
    const result = await wechatApi('draft/add', { access_token: token }, abort.signal, JSON.stringify({
      articles: [{ title, author, digest, content: article.html(urls), thumb_media_id: cover, need_open_comment: 0 }],
    }))
    const mediaId = requiredField(result.media_id, '微信未返回草稿编号。')
    res.json({ mediaId, contentMode: options.mode, uploadedImages: urls.size, title })
  } finally {
    res.off('close', close)
  }
}
