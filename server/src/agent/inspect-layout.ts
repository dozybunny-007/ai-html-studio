import type { LayoutIssue, LayoutReport } from '../../../shared/inspection.js'
import { withRender } from '../export.js'
import type { ToolContext } from './tools.js'

export async function inspectLayout({ draft, port, response, signal }: ToolContext): Promise<LayoutReport> {
  signal.throwIfAborted()
  if (!draft.project.blockOrder.length) return { totalHeight: 0, blockCount: 0, issueCount: 0, issues: [] }
  const report = await withRender(response, port, draft, 1, async (page, totalHeight) => {
    const result = await page.evaluate(titles => {
      const canvas = document.getElementById('studio-content')!
      const sections = canvas.querySelectorAll<HTMLElement>(':scope > section[data-block-id]')
      const issues: LayoutIssue[] = []
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
      const colors = new Map<string, Uint8ClampedArray>()
      const css = {
        color(value: string) {
          let rgba = colors.get(value)
          if (!rgba) {
            ctx.clearRect(0, 0, 1, 1)
            ctx.fillStyle = value
            ctx.fillRect(0, 0, 1, 1)
            rgba = ctx.getImageData(0, 0, 1, 1).data
            colors.set(value, rgba)
          }
          return rgba
        },
        luminance(rgb: ArrayLike<number>) {
          const [r, g, b] = [0, 1, 2].map(index => {
            const value = rgb[index] / 255
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        },
        background(el: Element) {
          let solid: Uint8ClampedArray | undefined
          for (let node: Element | null = el; node; node = node.parentElement) {
            const style = getComputedStyle(node)
            if (Number(style.opacity) !== 1 || style.mixBlendMode !== 'normal' || style.filter !== 'none') return
            if (solid) continue
            if (style.backgroundImage !== 'none') return
            const rgba = this.color(style.backgroundColor)
            if (rgba[3] === 255) solid = rgba
            else if (rgba[3] !== 0) return
          }
          return solid
        },
      }
      const canvasRect = canvas.getBoundingClientRect()
      for (const section of sections) {
        const blockId = section.dataset.blockId!
        const blockTitle = titles[blockId] ?? '区块'
        const { add } = {
          add(kind: LayoutIssue['kind'], severity: LayoutIssue['severity'], message: string) {
            issues.push({ blockId, blockTitle, kind, severity, message })
          },
        }
        const { height } = section.getBoundingClientRect()
        if (height < 60) add('balance', 'warning', `区块高度仅 ${Math.round(height)} px`)
        if (height > 3600) add('balance', 'warning', `区块高度达到 ${Math.round(height)} px`)
        const elements = [section, ...section.querySelectorAll<HTMLElement>('*')]
        const horizontal = elements.find(el => {
          const rect = el.getBoundingClientRect()
          if (!rect.width) return false
          const parent = (el.parentElement ?? canvas).getBoundingClientRect()
          const outside = rect.right > Math.min(parent.right, canvasRect.right) + 2 ||
            rect.left < Math.max(parent.left, canvasRect.left) - 2
          return outside || (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2 &&
            !['auto', 'scroll'].includes(getComputedStyle(el).overflowX))
        })
        if (horizontal) add('overflow', 'error', '内容横向超出容器或画布')
        const clipped = elements.find(el => el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 4 &&
          getComputedStyle(el).overflowY === 'hidden' && el.textContent?.trim())
        if (clipped) add('overflow', 'error', `文字被纵向裁切「${clipped.textContent?.trim().slice(0, 45)}」`)
        let slots = 0
        for (const el of elements) {
          if (el.hasAttribute('data-image-slot') && !el.querySelector('img') && !(el instanceof HTMLImageElement)) slots++
          const { width, height } = el.getBoundingClientRect()
          if (el instanceof HTMLImageElement) {
            const label = el.alt.trim().slice(0, 45)
            if (!el.naturalWidth) add('image_crop', 'error', label ? `图片无法加载「${label}」` : '图片无法加载')
            else if (width >= 30 && height >= 30) {
              const ratio = (el.naturalWidth / el.naturalHeight) / (width / height)
              if (Math.max(ratio, 1 / ratio) > 1.85) add('image_crop', 'warning', label ? `图片显示比例与原图差异较大「${label}」` : '图片显示比例与原图差异较大')
            }
          }
          const text = Array.from(el.childNodes).filter(node => node.nodeType === Node.TEXT_NODE)
            .map(node => node.textContent?.trim()).filter(Boolean).join(' ')
          if (!text || !width || !height) continue
          const style = getComputedStyle(el)
          if (style.visibility !== 'visible') continue
          const bg = css.background(el)
          if (!bg) continue
          const fg = css.color(style.color)
          const alpha = fg[3] / 255
          const textLight = css.luminance([0, 1, 2].map(i => fg[i] * alpha + bg[i] * (1 - alpha)))
          const bgLight = css.luminance(bg)
          const ratio = (Math.max(textLight, bgLight) + 0.05) / (Math.min(textLight, bgLight) + 0.05)
          const size = parseFloat(style.fontSize)
          const minimum = size >= 24 || (Number(style.fontWeight) >= 600 && size >= 18.67) ? 3 : 4.5
          if (ratio < minimum) add('contrast', 'warning', `文字「${text.slice(0, 45)}」对比度 ${ratio.toFixed(2)}∶1，低于 ${minimum}∶1`)
        }
        if (slots) add('empty_slot', 'warning', `有 ${slots} 处图片占位未填充`)
      }
      return { blockCount: sections.length, issues }
    }, draft.project.blockTitles)
    return { totalHeight, ...result, issueCount: result.issues.length }
  }, signal)
  signal.throwIfAborted()
  return report!
}
