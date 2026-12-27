import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'
import { chromePath } from '../server/src/export.ts'

const workspace = 'ws_wechat_test'
const appId = 'wx-test-app'
const secret = randomUUID()
const storage = await mkdtemp(join(tmpdir(), 'studio-wechat-'))
const uploads = []
const drafts = []
const mockErrors = []
let failureCode
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  try {
    let result
    if (url.pathname === '/cgi-bin/token') {
      assert.equal(url.searchParams.get('grant_type'), 'client_credential')
      assert.equal(url.searchParams.get('appid'), appId)
      assert.ok(url.searchParams.get('secret') === secret, 'Token exchange must use the request credential')
      result = failureCode === 40164
        ? { errcode: 40164, errmsg: 'invalid ip 203.0.113.42 ipv6 ::ffff:203.0.113.42, not in whitelist' }
        : { access_token: 'mock-token' }
    } else {
      assert.equal(url.searchParams.get('access_token'), 'mock-token')
      assert.equal(req.method, 'POST')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      if (url.pathname === '/cgi-bin/draft/add') {
        drafts.push(JSON.parse(body.toString()).articles[0])
        result = { media_id: `draft-${drafts.length}` }
      } else {
        const cover = url.pathname === '/cgi-bin/material/add_material'
        if (cover) assert.equal(url.searchParams.get('type'), 'image')
        else assert.equal(url.pathname, '/cgi-bin/media/uploadimg')
        assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/)
        const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData()
        const file = form.get('media')
        assert.equal(file.type, 'image/png')
        const png = Buffer.from(await file.arrayBuffer())
        assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
        if (failureCode === 48001) result = { errcode: 48001, errmsg: 'api unauthorized' }
        else {
          uploads.push({ cover, width: png.readUInt32BE(16), height: png.readUInt32BE(20) })
          result = cover ? { media_id: 'cover-id' } : { url: `http://mmbiz.qpic.cn/test/${uploads.length}` }
        }
      }
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(result))
  } catch (error) {
    mockErrors.push(error)
    res.statusCode = 500
    res.end('{}')
  }
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
  cwd: new URL('../', import.meta.url),
  env: {
    ...process.env, HOST: '127.0.0.1', PORT: '0', STUDIO_STORAGE_ROOT: storage, STUDIO_PUBLIC: '1',
    WECHAT_API_BASE: `http://127.0.0.1:${mock.address().port}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverOutput = ''
for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { serverOutput += chunk })
let origin
let browser

async function post(path, body, { status = 200, auth = false, method = 'POST', scope = workspace } = {}) {
  const headers = { 'X-Studio-Workspace': scope }
  if (!(body instanceof FormData)) headers['Content-Type'] = 'application/json'
  if (auth) Object.assign(headers, { 'X-WeChat-AppId': appId, 'X-WeChat-AppSecret': secret })
  const response = await fetch(origin + path, {
    method, headers, body: body instanceof FormData ? body : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  })
  const result = await response.json()
  assert.equal(response.status, status, `${result.error ?? path}
${serverOutput.replaceAll(secret, '[redacted]')}`)
  return result
}

async function assertNoSecret(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await assertNoSecret(path)
    else assert.ok(!(await readFile(path)).includes(secret), `Credential was written to ${path}`)
  }
}

try {
  for (let attempt = 0; !origin; attempt++) {
    origin = serverOutput.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    if (origin) break
    if (server.exitCode !== null || attempt >= 100) throw new Error('Express failed to start')
    await delay(50)
  }
  const initialConfig = await readFile(join(storage, 'data', 'config.json'))
  const { project } = await post('/api/projects', { title: '公众号测试' }, { status: 201 })
  const path = `/api/projects/${project.id}`
  const form = new FormData()
  form.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="red"/></svg>'], { type: 'image/svg+xml' }), 'wechat.svg')
  const uploaded = await post(`${path}/assets`, form, { status: 201 })
  const asset = uploaded.project.assets[0]
  await post(`${path}/blocks/${project.blockOrder[0]}`, { html:
    `<section class="min-h-[160px]" data-junk="x"><h1 id="heading" class="text-[32px] text-[var(--accent)]" contenteditable onclick="alert(1)">测试文章</h1><div class="grid grid-cols-2 gap-2" style="background-image:url('${path}/assets/${asset.filename}')"><p>保留文字</p><img src="${path}/assets/${asset.filename}" alt="测试插图"></div><p class="hidden">不可见</p><script>throw new Error()</script></section>`,
  }, { method: 'PUT' })
  await post(`${path}/wechat/copy-html`, {}, { scope: 'ws_other_scope', status: 404 })
  const rich = await post(`${path}/wechat/copy-html`, {})
  assert.equal(rich.mode, 'rich-html')
  assert.equal(rich.imageCount, 2)
  assert.doesNotMatch(rich.html, /<script\b|<style\b|\s(?:class|id|data-[\w-]+|contenteditable|on\w+)=|不可见|\/api\/projects\//)
  assert.match(rich.html, /style="[^"]*font-size: 32px/)
  assert.match(rich.html, /display: flex;[^"]*flex-wrap: wrap/)
  assert.match(rich.html, /src="data:image\/svg\+xml;base64,/)
  assert.match(rich.html, /background-image: url\(&quot;data:image\/svg\+xml;base64,/)
  assert.match(rich.plainText, /测试文章[\s\S]*保留文字/)
  const slices = await post(`${path}/wechat/copy-html`, { mode: 'image-slices', scale: 3, sliceLines: [80] })
  assert.equal(slices.imageCount, 2)
  assert.match(slices.html, /line-height:0;font-size:0/)
  const firstPng = Buffer.from(slices.html.match(/data:image\/png;base64,([^"]+)/)[1], 'base64')
  assert.equal(firstPng.readUInt32BE(16), 2250)
  assert.equal(firstPng.readUInt32BE(20), 240)
  assert.match((await post(`${path}/wechat/draft`, { appId, appSecret: secret }, { status: 400 })).error, /AppID 和 AppSecret/)

  const imageDraft = await post(`${path}/wechat/draft`, { contentMode: 'image-slices', sliceLines: [80] }, { auth: true })
  assert.deepEqual(imageDraft, { mediaId: 'draft-1', contentMode: 'image-slices', uploadedImages: 2, title: project.title })
  assert.deepEqual(uploads.slice(0, 2), [{ cover: true, width: 1500, height: 160 }, { cover: false, width: 1500, height: 160 }])
  assert.match(drafts[0].content, /line-height:0;font-size:0/)
  assert.deepEqual([...drafts[0].content.matchAll(/src="([^"]+)"/g)].map(match => match[1]),
    ['https://mmbiz.qpic.cn/test/2', 'https://mmbiz.qpic.cn/test/3'])
  assert.equal(drafts[0].thumb_media_id, 'cover-id')

  const richDraft = await post(`${path}/wechat/draft`, {
    contentMode: 'rich-html', coverAssetId: asset.id, title: '正式标题', digest: '测试摘要', author: '编辑',
  }, { auth: true })
  assert.equal(richDraft.mediaId, 'draft-2')
  assert.equal(richDraft.uploadedImages, 1)
  assert.deepEqual(uploads.slice(3), [{ cover: true, width: 64, height: 48 }, { cover: false, width: 64, height: 48 }])
  assert.match(drafts[1].content, /src="https:\/\/mmbiz\.qpic\.cn\/test\/5"/)
  assert.doesNotMatch(drafts[1].content, /data:image|\/api\/projects\//)
  assert.equal(drafts[1].title, '正式标题')
  assert.equal(drafts[1].author, '编辑')
  assert.equal(drafts[1].digest, '测试摘要')
  assert.equal(drafts[1].need_open_comment, 0)

  const tripleDraft = await post(`${path}/wechat/draft`, {
    contentMode: 'image-slices', scale: 3, sliceLines: [80],
  }, { auth: true })
  assert.equal(tripleDraft.mediaId, 'draft-3')
  assert.deepEqual(uploads.slice(5, 7), [
    { cover: true, width: 1500, height: 160 },
    { cover: false, width: 2250, height: 240 },
  ])

  for (const [code, message] of [[40164, /IP 白名单.*203\.0\.113\.42/], [48001, /一键复制到公众号/]]) {
    failureCode = code
    const result = await post(`${path}/wechat/draft`, { contentMode: 'rich-html' }, { auth: true, status: 502 })
    assert.equal(result.code, code)
    assert.match(result.error, message)
    if (code === 40164) assert.equal(result.ip, '203.0.113.42')
  }
  assert.deepEqual(mockErrors, [])
  assert.deepEqual(await readFile(join(storage, 'data', 'config.json')), initialConfig)
  await assertNoSecret(storage)
  assert.ok(!serverOutput.includes(secret), 'AppSecret must not appear in server logs')

  browser = await puppeteer.launch({
    executablePath: await chromePath(), headless: true,
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? { args: ['--no-sandbox'] } : {}),
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  await page.setViewport({ width: 1440, height: 950 })
  await page.evaluateOnNewDocument(workspace => {
    localStorage.setItem('studio-workspace-id', workspace)
    Object.defineProperty(navigator.clipboard, 'write', { value: async ([item]) => {
      window.wechatClipboard = Object.fromEntries(await Promise.all(item.types.map(async type =>
        [type, await (await item.getType(type)).text()])))
    } })
  }, workspace)
  assert.equal((await page.goto(origin)).status(), 200, 'Run npm run build before test:wechat')
  const open = () => page.locator('.view-controls button[aria-haspopup="dialog"]::-p-text(公众号)').click()
  const draftTab = () => page.locator('.wechat-tabs [role="tab"]:last-child').click()
  await open()
  await page.waitForSelector('dialog.wechat-dialog[open]')
  assert.match(await page.$eval('[role="tab"][aria-selected="true"]', tab => tab.textContent), /一键复制/)
  await draftTab()
  await page.locator('.wechat-dialog input[autocomplete="off"]:not([type="password"])').fill(appId)
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('studio-wechat-config')).appId), appId)
  await page.keyboard.press('Escape')
  await page.reload()
  await open()
  await draftTab()
  assert.equal(await page.$eval('.wechat-dialog input[autocomplete="off"]', input => input.value), appId)
  await page.keyboard.press('ArrowLeft')
  const submit = '.wechat-dialog button[type="submit"]'
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent === '复制到剪贴板', {}, submit)
  await page.locator(submit).click()
  await page.waitForFunction(() => document.querySelector('.wechat-dialog [role="status"]')?.textContent.includes('已复制正文'))
  const clipboard = await page.evaluate(() => window.wechatClipboard)
  assert.match(clipboard['text/html'], /<section style=/)
  assert.ok(clipboard['text/plain'].trim())
  console.log('WeChat integration passed: scoped clipboard exports, both draft modes, credential privacy, API errors and Chrome modal.')
} finally {
  try {
    await browser?.close()
    if (server.exitCode === null) {
      const exited = once(server, 'exit')
      server.kill('SIGTERM')
      await exited
    }
  } finally {
    mock.closeAllConnections()
    await new Promise(resolve => mock.close(resolve))
    await rm(storage, { recursive: true, force: true })
  }
}
