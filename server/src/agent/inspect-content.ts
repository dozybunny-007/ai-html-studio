import type { ContentReport } from '../../../shared/inspection.js'
import { htmlExcerpt } from '../html.js'
import type { ToolContext } from './tools.js'
import { tokens } from './inspection-text.js'

const date = /\d{4}-\d{1,2}-\d{1,2}(?!\d)/
const measurement = /(?:[¥$€£]\s*)?\d+(?:,\d{3})*(?:\.\d+)?/
const unit = /%|‰|(?:km²|km|mm|cm|kg|mg|m²|m|g|ml|l|kwh|kw|w|gb|mb|ms|s|h|usd|cny|rmb)(?![a-z\d])|(?:万|亿)?(?:平方公里|平方米|公里|千米|厘米|毫米|公顷|米|千克|公斤|克|吨|美元|人民币|元|年|月|日|天|小时|分钟|秒|支|队|人|名|位|场|届|项|家|次|个|件|组|张|篇|套|所|座|倍|万|亿)/
const facts = new RegExp(String.raw`(?<![a-z0-9])(?:${date.source}|${measurement.source}(?:\s*(?:${unit.source}))?)`, 'gi')

function numericFacts(text: string) {
  return Array.from(text.normalize('NFKC').matchAll(facts), ([label]) => ({
    label, key: label.toLowerCase().replace(/[\s,]/g, ''), hasUnit: /[^0-9.,]/.test(label),
  }))
}

export function inspectContent({ draft, attachedDocuments = [] }: ToolContext, sourceText?: string): ContentReport {
  const sources = sourceText?.trim() ? [{ name: '来源文本', text: sourceText }] : attachedDocuments
  const rendered = draft.project.blockOrder.map(id => htmlExcerpt(draft.blocks[id], Infinity)).join('\n')
  const presentFacts = new Set(numericFacts(rendered).map(fact => fact.key))
  const pageTokens = tokens(rendered)
  const missing = new Map<string, string>()
  const omittedSections: ContentReport['omittedSections'] = []
  for (const { name, text } of sources) {
    for (const fact of numericFacts(text)) {
      if (fact.hasUnit && !presentFacts.has(fact.key) && !missing.has(fact.key)) missing.set(fact.key, fact.label)
    }
    for (const paragraph of text.split(/\r?\n\s*\r?\n|\r?\n(?=[ \t]*(?:#{1,6}|[-*+])\s)|(?<=[。！？.!?])\r?\n/)) {
      const excerpt = paragraph.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 20).join(' ')
      if (!excerpt) continue
      const terms = tokens(excerpt)
      const matched = [...terms].filter(term => pageTokens.has(term)).length
      if (terms.size && matched / terms.size < 0.35) omittedSections.push({ source: name, excerpt: excerpt.slice(0, 100) })
    }
  }
  const missingNumbers = [...missing.values()]
  const issueCount = missingNumbers.length + omittedSections.length
  return {
    hasSourceDocuments: sources.length > 0, missingNumbers, omittedSections, issueCount,
    summary: !sources.length ? '未提供来源文档' : issueCount
      ? `缺少 ${missingNumbers.length} 项数字事实，疑似遗漏 ${omittedSections.length} 段内容`
      : '未发现缺失的数字事实或主要段落',
  }
}
