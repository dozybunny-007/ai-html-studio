import { defaultTreeAdapter as tree, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import type { AssetMatchReport } from '../../../shared/inspection.js'
import { projectAssetPath } from '../../../shared/render.js'
import { withRender } from '../export.js'
import { sectionHtml } from '../html.js'
import { tokens } from './inspection-text.js'
import type { ToolContext } from './tools.js'

type ElementNode = DefaultTreeAdapterTypes.Element
function descendants(parent: DefaultTreeAdapterTypes.ParentNode): ElementNode[] {
  return parent.childNodes.filter(tree.isElementNode).flatMap(child => [child, ...descendants(child)])
}

export async function autoMatchAssets({ draft, blockId, port, response, signal }: ToolContext): Promise<AssetMatchReport> {
  signal.throwIfAborted()
  const { project, blocks } = draft
  const uncaptionedAssets = project.assets.filter(asset => !asset.caption?.trim())
    .map(({ id, originalName }) => ({ id, originalName }))
  const assignments: AssetMatchReport['assignments'] = []
  const report = { filledCount: 0, remainingSlots: 0, uncaptionedCount: uncaptionedAssets.length, uncaptionedAssets, assignments }
  if (!project.blockOrder.some(id => (!blockId || blockId === id) && /data-image-slot|dashed/i.test(blocks[id]))) return report
  const slots = await withRender(response, port, draft, 1, page => page.evaluate(target => {
    return [...document.querySelectorAll<HTMLElement>('#studio-content > section[data-block-id]')].flatMap(section => {
      const id = section.dataset.blockId!
      if (target && id !== target) return []
      const sectionContext = Array.from(section.querySelectorAll('h1,h2,h3,h4,p'))
        .filter(el => !el.closest('[data-image-slot], .border-dashed'))
        .map(el => el.textContent?.trim()).filter(Boolean).join(' ').slice(0, 200)
      const candidates = Array.from(section.querySelectorAll<HTMLElement>('*'))
      const selected = new Set<Element>()
      return candidates.flatMap((el, index) => {
        if (!(el instanceof HTMLElement) || el instanceof HTMLImageElement || el.querySelector('img') ||
          [...selected].some(parent => parent.contains(el))) return []
        const text = el.textContent?.trim() ?? ''
        const { width, height } = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        const dashed = el.classList.contains('border-dashed') || style.borderStyle.includes('dashed')
        if (!el.hasAttribute('data-image-slot') && !(dashed && width >= 60 && height >= 60 &&
          /^(?:[+＋]\s*)?(?:待补(?:图片)?|图片(?:待补|占位)?|上传(?:图片)?|photo|image)?$/i.test(text))) return []
        selected.add(el)
        const hint = [...el.classList].map(name => /^aspect-(?:\[)?(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)(?:\])?$/.exec(name)).find(Boolean)
        const ratio = hint ? Number(hint[1]) / Number(hint[2]) :
          el.classList.contains('aspect-square') ? 1 : el.classList.contains('aspect-video') ? 16 / 9 :
          width && height ? width / height : null
        const caption = el.closest('figure')?.querySelector('figcaption')?.textContent?.trim().slice(0, 100)
        const context = `${sectionContext} ${caption ?? ''}`
        return [{ id, index, hint: `${el.getAttribute('data-image-slot') ?? ''} ${text}`.slice(0, 180),
          context, ratio: ratio && Number.isFinite(ratio) ? ratio : null, width, height, dashed }]
      })
    })
  }, blockId), signal)
  signal.throwIfAborted()
  if (!slots?.length) return report
  if (!project.assets.length) return { ...report, remainingSlots: slots.length }

  const assets = project.assets.map(asset => ({ asset, terms: tokens(`${asset.caption ?? ''} ${asset.originalName}`) }))
  const ranked = slots.map(slot => {
    const explicit = tokens(slot.hint)
    const context = tokens(`${project.blockTitles[slot.id] ?? ''} ${slot.context}`)
    const candidates = assets.map(({ asset, terms }) => {
      const direct = [...explicit].filter(term => terms.has(term)).length
      const nearby = [...context].filter(term => !explicit.has(term) && terms.has(term)).length
      const distance = slot.ratio && asset.width && asset.height
        ? Math.abs(Math.log(slot.ratio / (asset.width / asset.height))) : undefined
      const affinity = distance === undefined ? 0 : 2 * Math.exp(-distance * 2)
      const reason = [direct || nearby ? '说明或文件名与区块内容相关' : '', distance !== undefined && distance <= 0.35 ? '图片比例接近占位框' : '']
        .filter(Boolean).join('，') || '按素材库顺序匹配'
      return { asset, score: direct * 3 + nearby * 0.6 + affinity, reason }
    }).sort((a, b) => b.score - a.score)
    return { slot, candidates }
  }).sort((a, b) => b.candidates[0].score - a.candidates[0].score)

  const parsed = new Map<string, { fragment: DefaultTreeAdapterTypes.DocumentFragment; nodes: ElementNode[] }>()
  const used = new Set<string>()
  for (const { slot, candidates } of ranked) {
    let block = parsed.get(slot.id)
    if (!block) {
      const fragment = parseFragment(blocks[slot.id])
      block = { fragment, nodes: descendants(fragment).slice(1) }
      parsed.set(slot.id, block)
    }
    const slotNode = block.nodes[slot.index]
    if (!slotNode) continue
    if (used.size === assets.length) used.clear()
    const { asset, reason } = candidates.find(({ asset }) => !used.has(asset.id))!
    used.add(asset.id)
    const classes = new Set(slotNode.attrs.find(attr => attr.name === 'class')?.value.split(/\s+/).filter(Boolean))
    classes.delete('border-dashed')
    classes.add('overflow-hidden')
    if (slot.dashed) classes.add('border-solid')
    const style = slotNode.attrs.find(attr => attr.name === 'style')
    if (style && slot.dashed) style.value = style.value.replace(/(\bborder(?:-[a-z-]+)?\s*:[^;]*?)\bdashed\b/gi, '$1solid')
    if (slot.height > 0 && ![...classes].some(name => /^(?:aspect-|h-|min-h-)/.test(name)) &&
        !/(?:height|aspect-ratio)\s*:/.test(style?.value ?? '')) classes.add(`h-[${Math.round(slot.height)}px]`)
    slotNode.attrs = slotNode.attrs.filter(attr => !['class', 'data-image-slot'].includes(attr.name))
    slotNode.attrs.push({ name: 'class', value: [...classes].join(' ') })
    for (const child of [...slotNode.childNodes]) tree.detachNode(child)
    const img = tree.createElement('img', slotNode.namespaceURI, [
      { name: 'src', value: projectAssetPath(project.id, asset.filename) },
      { name: 'alt', value: asset.caption?.trim() || asset.originalName },
      { name: 'class', value: 'h-full w-full object-cover block' },
    ])
    tree.appendChild(slotNode, img)
    assignments.push({ blockId: slot.id, blockTitle: project.blockTitles[slot.id] ?? '区块',
      assetId: asset.id, assetName: asset.originalName, reason })
  }
  for (const [id, { fragment }] of parsed) {
    if (assignments.some(assignment => assignment.blockId === id)) blocks[id] = sectionHtml(serialize(fragment), id, 'share')
  }
  return { ...report, filledCount: assignments.length, remainingSlots: slots.length - assignments.length }
}
