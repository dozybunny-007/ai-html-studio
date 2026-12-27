import { Plus, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import type { AgentPlan, AgentPlanBlock } from '../../shared/agent'

interface Props {
  plan: AgentPlan
  disabled: boolean
  onConfirm: (plan: AgentPlan) => void
  onCancel: () => void
}

export function AgentPlanCard({ plan, disabled, onConfirm, onCancel }: Props) {
  const [blocks, setBlocks] = useState(plan.blocks)
  const nextId = useRef(0)
  function edit(id: string, field: 'title' | 'goal', value: string) {
    setBlocks(previous => previous.map(block => block.id === id ? { ...block, [field]: value } : block))
  }

  function add() {
    let id: string
    do { id = `planned-${++nextId.current}` } while (blocks.some(block => block.id === id))
    const block: AgentPlanBlock = { id, title: '', goal: '' }
    setBlocks(previous => [...previous, block])
  }

  return <section className="agent-plan" aria-label="排版方案">
    <h3>排版方案</h3>
    <p>{plan.summary}</p>
    <p><strong>主题方向</strong> {plan.themeDirection}</p>
    {blocks.map((block, index) => <div className="agent-plan-row" key={block.id}>
      <input value={block.title} aria-label={`区块 ${index + 1} 标题`} placeholder="区块标题" maxLength={120} disabled={disabled}
        onChange={event => edit(block.id, 'title', event.target.value)} />
      <button type="button" className="icon-button" aria-label={`删除计划区块 ${index + 1}`} disabled={disabled}
        onClick={() => setBlocks(previous => previous.filter(item => item.id !== block.id))}><Trash2 size={16} /></button>
      <textarea value={block.goal} aria-label={`区块 ${index + 1} 目标`} placeholder="排版目标" maxLength={2000} rows={2} disabled={disabled}
        onChange={event => edit(block.id, 'goal', event.target.value)} />
    </div>)}
    <button type="button" className="tool-button" disabled={disabled || blocks.length >= 12} onClick={add}><Plus size={16} />添加区块</button>
    <div className="agent-actions">
      <button type="button" className="button" disabled={disabled} onClick={onCancel}>取消</button>
      <button type="button" className="primary-button" disabled={disabled || blocks.some(block => !block.title.trim() || !block.goal.trim())}
        onClick={() => onConfirm({ ...plan, blocks })}>确认并执行</button>
    </div>
  </section>
}
