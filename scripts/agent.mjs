import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'
import { chromePath } from '../server/src/export.ts'

const plan = { summary: '杂志首页', themeDirection: '暖白与衬线字体', blocks: [{ id: 'cover', title: '原始标题', goal: '设计封面' }] }
const requests = []
let gate
let mockError
const model = createServer(async (req, res) => {
  const closed = once(res, 'close')
  try {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push(body)
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer agent-key')
    assert.equal(body.model, 'mock-agent')
    const context = JSON.parse(body.messages[1].content)
    const { prompt } = context
    const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    const complete = message => json({
      id: 'mock', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: null, ...message } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })
    if (!context.plan) {
      if (prompt === 'native') {
        assert.equal(context.attachedDocuments[0].text, '文档内容')
        assert.equal(context.canvasWidth, 750)
        assert.deepEqual(context.blocks.map(block => block.id), before.project.blockOrder)
      }
      return complete({ content: '```json\n' + JSON.stringify(plan) + '\n```' })
    }
    if (prompt === 'fallback' && body.tools) return json({ error: { message: 'tools are not supported' } }, 400)
    const steps = body.messages.filter(message => message.role === (body.tools ? 'tool' : 'assistant')).length
    if (body.tools) {
      assert.equal(body.tool_choice, 'auto')
      assert.ok(body.tools.some(tool => tool.function.name === 'write_block'))
    }
    if (steps === 2 && gate) {
      const paused = gate
      paused.entered.resolve()
      await Promise.race([paused.release.promise, closed])
      if (res.destroyed) { paused.closed.resolve(); return }
    }
    const title = context.plan.blocks[0].title
    const actions = [
      { action: 'set_theme', args: { themeVars: { '--bg-primary': '#faf0e3' } } },
      { action: 'write_block', args: { title, html: `<section><h1>${title}</h1></section>` } },
      { action: 'finish_task', args: { summary: '封面已排版' } },
    ]
    const { action, args } = actions[steps]
    return body.tools ? complete({
      tool_calls: [{ id: `call_${steps}`, type: 'function', function: { name: action, arguments: JSON.stringify(args) } }],
    }) : complete({ content: JSON.stringify({ action, args }) })
  } catch (error) {
    mockError = error
    res.destroy()
  }
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')
const baseUrl = `http://127.0.0.1:${model.address().port}/v1`
const storage = await mkdtemp(join(tmpdir(), 'ai-html-studio-agent-'))
const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
  cwd: new URL('../', import.meta.url),
  env: { ...process.env, PORT: '0', HOST: '127.0.0.1', STUDIO_PUBLIC: '0', STUDIO_STORAGE_ROOT: storage },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const stopped = once(server, 'close')
let output = ''
for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { output += chunk })

const workspace = 'ws_agent_test'
let browser
let origin
let path
let before
let projectFile
let snapshotDir
const headers = {
  'X-Studio-Workspace': workspace, 'X-AI-Base-Url': baseUrl, 'X-AI-Api-Key': 'agent-key', 'X-AI-Model': 'mock-agent',
}
async function request(path, body, signal = AbortSignal.timeout(8000), method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(origin + '/api' + path, {
    method, headers: { ...headers, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal,
  })
  if (!response.ok) assert.fail(mockError?.stack ?? `HTTP ${response.status}: ${await response.text()}`)
  return response
}
function events(text) {
  return text.trim().split('\n\n').filter(Boolean).map(frame => {
    const [event, data] = frame.split('\n')
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) }
  })
}
function pauseFinish() {
  gate = { entered: Promise.withResolvers(), release: Promise.withResolvers(), closed: Promise.withResolvers() }
  return gate
}
async function waitFor(promise) {
  const timer = new AbortController()
  try {
    return await Promise.race([promise, delay(8000, undefined, { signal: timer.signal }).then(() => assert.fail('Mock timed out'))])
  } finally {
    timer.abort()
  }
}
async function assertRestored() {
  const state = await (await request(path)).json()
  assert.deepEqual({ ...state, project: { ...state.project, updatedAt: before.project.updatedAt } }, before)
}

try {
  for (let attempt = 0; !origin; attempt++) {
    origin = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    if (origin) break
    assert.ok(server.exitCode === null && attempt < 100, output)
    await delay(50)
  }
  const created = await fetch(origin + '/api/projects', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Agent Test', canvasWidth: 750 }),
  })
  assert.equal(created.status, 201)
  before = await created.json()
  path = '/projects/' + before.project.id
  const dir = join(storage, 'projects', workspace, before.project.id)
  projectFile = join(dir, 'project.json')
  snapshotDir = join(dir, 'snapshots')
  const initialFile = await readFile(projectFile, 'utf8')

  const planned = await (await request(path + '/agent/plan', {
    prompt: 'native', attachedDocuments: [{ name: 'test.txt', text: '文档内容' }],
  })).json()
  assert.deepEqual(planned.plan, plan)
  assert.equal(planned.usage.totalTokens, 15)
  assert.equal(await readFile(projectFile, 'utf8'), initialFile)
  assert.deepEqual(await readdir(snapshotDir), [])
  console.log('PASS  structured plan, document context, and read-only storage')

  async function run(prompt) {
    const response = await request(path + '/agent/execute', { prompt, plan: planned.plan })
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    const timeline = events(await response.text())
    assert.deepEqual(timeline.filter(item => item.event === 'step').map(item => item.data.status),
      ['running', 'done', 'running', 'done', 'running', 'done'])
    assert.equal(timeline.filter(item => item.event === 'preview').length, 2)
    assert.equal(timeline.findLast(item => item.event === 'usage').data.totalTokens, 45)
    assert.equal(timeline.at(-1).event, 'done', JSON.stringify(timeline.at(-1)))
    const result = timeline.at(-1).data
    const id = result.state.project.blockOrder.at(-1)
    assert.match(result.state.blocks[id], /原始标题/)
    assert.equal(result.state.project.themeVars['--bg-primary'], '#faf0e3')
    assert.deepEqual(await (await request(path)).json(), result.state)
    return result
  }
  const native = await run('native')
  assert.deepEqual(await readdir(snapshotDir), [native.snapshotId + '.json'])
  await request(path + '/snapshots/' + native.snapshotId + '/restore', {})
  await assertRestored()
  console.log('PASS  native tool calls, preview, usage, single snapshot and restore')

  const index = requests.length
  const fallback = await run('fallback')
  assert.ok(requests[index].tools)
  assert.ok(requests.slice(index + 1).every(body => !body.tools))
  await request(path + '/snapshots/' + fallback.snapshotId + '/restore', {})
  console.log('PASS  automatic JSON-action fallback')

  const snapshots = await readdir(snapshotDir)
  const restoredFile = await readFile(projectFile, 'utf8')
  const limited = await request(path + '/agent/execute', { prompt: 'limited', plan, maxSteps: 1 })
  const limitedEvents = events(await limited.text())
  assert.equal(limitedEvents.findLast(item => item.event === 'usage').data.steps, 1)
  assert.equal(limitedEvents.at(-1).event, 'error')
  assert.equal(await readFile(projectFile, 'utf8'), restoredFile)
  assert.deepEqual(await readdir(snapshotDir), snapshots)
  console.log('PASS  step ceiling prevents committing an incomplete draft')

  const paused = pauseFinish()
  const controller = new AbortController()
  const response = await request(path + '/agent/execute', { prompt: 'abort', plan }, controller.signal)
  const reading = response.text().then(() => assert.fail('Expected a cancelled response'), error => {
    assert.equal(error.name, 'AbortError')
  })
  await waitFor(paused.entered.promise)
  controller.abort()
  await reading
  await waitFor(paused.closed.promise)
  gate = undefined
  assert.equal(await readFile(projectFile, 'utf8'), restoredFile)
  assert.deepEqual(await readdir(snapshotDir), snapshots)
  console.log('PASS  mid-run cancellation aborts the upstream model and preserves storage')

  const concurrent = pauseFinish()
  const racing = await request(path + '/agent/execute', { prompt: 'concurrent', plan })
  await waitFor(concurrent.entered.promise)
  const changed = await (await request(path, { title: '并发修改' }, undefined, 'PATCH')).json()
  concurrent.release.resolve()
  assert.match(events(await racing.text()).at(-1).data.message, /项目已被修改/)
  gate = undefined
  assert.deepEqual(await (await request(path)).json(), changed)
  assert.deepEqual(await readdir(snapshotDir), snapshots)
  console.log('PASS  optimistic concurrency preserves another editor’s changes')

  browser = await puppeteer.launch({
    executablePath: await chromePath(), headless: true,
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? { args: ['--no-sandbox'] } : {}),
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 950 })
  await page.evaluateOnNewDocument(({ id, workspace, baseUrl }) => {
    localStorage.setItem('studio-project', id)
    localStorage.setItem('studio-workspace-id', workspace)
    localStorage.setItem('studio-ai-config', JSON.stringify({ baseUrl, apiKey: 'agent-key', model: 'mock-agent' }))
  }, { id: before.project.id, workspace, baseUrl })
  assert.equal((await page.goto(origin)).status(), 200, 'Run npm run build before test:agent')
  const button = text => page.locator(`button::-p-text(${text})`).click()
  await button('Agent')
  await page.locator('[aria-label="编辑指令"]').fill('browser')
  await page.locator('[aria-label="发送指令"]').click()
  assert.match(await page.locator('.agent-plan h3').map(node => node.textContent).wait(), /排版方案/)
  await page.locator('[aria-label="区块 1 标题"]').fill('浏览器修改标题')
  const live = pauseFinish()
  await button('确认并执行')
  await waitFor(live.entered.promise)
  await page.waitForSelector('.agent-timeline li[data-status="done"]:nth-child(2)')
  const frame = await (await page.waitForSelector('iframe[aria-label="项目实时画布"]')).contentFrame()
  await frame.waitForFunction(() => [...document.querySelectorAll('h1')].some(node => node.textContent === '浏览器修改标题'))
  assert.deepEqual(await (await request(path)).json(), changed)
  live.release.resolve()
  gate = undefined
  await button('撤回整轮修改')
  await page.waitForFunction(() => document.querySelector('.chat-restore')?.textContent === '已撤回')
  await frame.waitForFunction(() => ![...document.querySelectorAll('h1')].some(node => node.textContent === '浏览器修改标题'))
  const restored = await (await request(path)).json()
  assert.deepEqual({ ...restored, project: { ...restored.project, updatedAt: changed.project.updatedAt } }, changed)
  console.log('PASS  Chrome Agent mode, editable plan, live timeline and canvas, whole-run undo')
} finally {
  gate?.release.resolve()
  await browser?.close()
  server.kill()
  await stopped
  model.closeAllConnections()
  await new Promise(resolve => model.close(resolve))
  await rm(storage, { recursive: true, force: true })
}
