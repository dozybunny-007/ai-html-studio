import { randomUUID } from 'node:crypto'
import type { Page } from 'puppeteer-core'
import { projectAssetPath } from '../../shared/render.js'
import type { Project } from '../../shared/types.js'

const escapeAttribute = (value: string) => value.replace(/[&"<>'\s]/g, character =>
  `&#${character.charCodeAt(0)};`)

export async function compileWeChatHtml(page: Page, project: Project, imageUrlMap = new Map<string, string>()) {
  const marker = `studio-wechat-${randomUUID()}-`
  const assetPaths = project.assets.map(asset => projectAssetPath(project.id, asset.filename))
  const result = await page.evaluate(({ marker, assetPaths }) => {
    const root = document.getElementById('studio-content')!
    const container = document.createElement('div')
    const tags = new Set('section div p span h1 h2 h3 h4 h5 h6 a img br hr strong b em i u s del sub sup blockquote pre code ul ol li table thead tbody tfoot tr th td caption figure figcaption'.split(' '))
    const discard = new Set('script style template noscript iframe object embed video audio canvas svg math link meta input button select textarea'.split(' '))
    const assets = new Set(assetPaths)
    const references: string[] = []
    let imageCount = 0

    const compiler = {
      imageReference(source: string) {
        if (!source) return
        if (!URL.canParse(source, location.href)) return
        const url = new URL(source, location.href)
        const local = url.origin === location.origin && assets.has(url.pathname)
        const raster = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);base64,[a-z\d+/=]+$/i.test(source)
        if (!local && !raster) return
        const key = local ? url.pathname : source
        let index = references.indexOf(key)
        if (index === -1) index = references.push(key) - 1
        imageCount++
        return `${marker}${index}.`
      },

      walk(source: Node, parent: HTMLElement, grid?: number) {
        if (source.nodeType === Node.TEXT_NODE) {
          parent.append(document.createTextNode(source.textContent ?? ''))
          return
        }
        if (!(source instanceof HTMLElement)) return
        const name = source.localName
        const css = getComputedStyle(source)
        if (discard.has(name) || css.display === 'none' || css.visibility === 'hidden' ||
            css.visibility === 'collapse' || css.opacity === '0') return
        const target = document.createElement(tags.has(name) ? name : 'section')
        const style = target.style
        const properties = [
          'background-color', 'color', 'font-family', 'font-size', 'font-weight', 'font-style',
          'line-height', 'letter-spacing', 'text-align', 'text-decoration', 'white-space',
          'padding', 'margin', 'border-radius', 'max-width', 'display', 'flex-direction',
          'flex-wrap', 'justify-content', 'align-items', 'gap', 'box-sizing',
          'border-top', 'border-right', 'border-bottom', 'border-left', 'border-collapse',
          'list-style-type', 'overflow-wrap', 'opacity',
        ]
        for (const property of properties) {
          const value = css.getPropertyValue(property)
          if ((property === 'flex-direction' && value === 'row') || (property === 'flex-wrap' && value === 'nowrap')) continue
          style.setProperty(property, value)
        }
        const background = /^url\("([^"]+)"\)$/.exec(css.backgroundImage)
        const backgroundRef = background && this.imageReference(background[1])
        if (backgroundRef) {
          style.backgroundImage = `url("${backgroundRef}")`
          style.backgroundSize = css.backgroundSize
          style.backgroundPosition = css.backgroundPosition
          style.backgroundRepeat = css.backgroundRepeat
        } else if (/^(?:(?:repeating-)?(?:linear|radial|conic)-gradient)\(/.test(css.backgroundImage) &&
                   !/url\(/i.test(css.backgroundImage)) {
          style.backgroundImage = css.backgroundImage
        }
        const width = parseFloat(css.width)
        const parentWidth = source.parentElement && parseFloat(getComputedStyle(source.parentElement).width)
        if (width > 0 && parentWidth && css.display !== 'inline') {
          style.width = `${Math.min(100, width / parentWidth * 100).toFixed(3)}%`
        }

        let columns: number | undefined
        if (css.display === 'grid' || css.display === 'inline-grid') {
          columns = css.gridTemplateColumns.match(/[\d.]+px/g)?.length ?? 1
          style.display = css.display === 'grid' ? 'flex' : 'inline-flex'
          style.flexWrap = 'wrap'
        }
        if (grid && grid > 1) {
          const gap = getComputedStyle(source.parentElement!).columnGap
          style.flex = `0 0 calc((100% - ${gap === 'normal' ? '0px' : gap} * ${grid - 1}) / ${grid})`
          style.minWidth = '0'
        }
        if (name === 'img' && source instanceof HTMLImageElement) {
          const ref = this.imageReference(source.currentSrc || source.getAttribute('src') || '')
          if (!ref) return
          target.setAttribute('src', ref)
          target.setAttribute('alt', source.alt)
          Object.assign(style, { maxWidth: '100%', height: 'auto', display: 'block' })
        }
        if (name === 'a') {
          const href = source.getAttribute('href')
          if (href && /^(?:https?:\/\/|mailto:|tel:)/i.test(href)) target.setAttribute('href', href)
        }
        for (const attribute of ['colspan', 'rowspan', 'start']) {
          const value = source.getAttribute(attribute)
          if (value && /^\d+$/.test(value)) target.setAttribute(attribute, value)
        }
        if (source === root) {
          style.display = 'block'
          style.width = '100%'
          style.maxWidth = '100%'
          style.backgroundColor = getComputedStyle(document.body).backgroundColor
        }
        parent.append(target)
        for (const child of source.childNodes) this.walk(child, target, columns)
      }
    }

    compiler.walk(root, container)
    // Derive plain text from the same filtered fragment as the rich content.
    const textDocument = document.implementation.createHTMLDocument()
    const textRoot = textDocument.body.appendChild(textDocument.importNode(container, true))
    textRoot.querySelectorAll('img').forEach(image => image.replaceWith(image.alt))
    for (const block of textRoot.querySelectorAll('section,div,p,h1,h2,h3,h4,h5,h6,li,br,tr,blockquote,pre,figcaption')) block.after('\n')
    const plainText = (textRoot.textContent ?? '').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    return { template: container.innerHTML, plainText, references, imageCount }
  }, { marker, assetPaths })

  return {
    ...result,
    html: (urls = imageUrlMap, onImage?: (url: string) => void) => result.template.replace(new RegExp(`${marker}(\\d+)\\.`, 'g'),
      (_match, index: string) => {
        const url = urls.get(result.references[Number(index)]) ?? ''
        onImage?.(url)
        return escapeAttribute(url)
      }),
  }
}

export function seamlessWeChatHtml(urls: string[], onImage?: (url: string) => void) {
  const images = urls.map(url => {
    onImage?.(url)
    return `<img src="${escapeAttribute(url)}" alt="" style="width:100%;display:block;vertical-align:top;margin:0;padding:0;border:0;" />`
  })
  return `<section style="margin:0;padding:0;line-height:0;font-size:0;">${images.join('')}</section>`
}
