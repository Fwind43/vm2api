import { isApiError } from '@/lib/api'

export type ClashNodeItem = {
  name: string
  type: string
  server: string
  port: number
  imported?: boolean
  retired?: boolean
  in_catalog?: boolean
  proxy_id?: string | null
  enabled?: boolean | null
  bound_vm_ids?: string[]
}

export type ClashBoundNode = {
  name: string
  proxy_id?: string | null
  bound_vm_ids: string[]
}

export type ClashNodeStatusFilter = 'all' | 'imported' | 'unimported'

export function extractBoundNodes(error: unknown): ClashBoundNode[] {
  if (!isApiError(error) || error.code !== 'clash_bound_nodes') return []
  const details = error.details as { bound?: unknown } | undefined
  if (!Array.isArray(details?.bound)) return []
  return details.bound.filter(
    (item): item is ClashBoundNode =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as ClashBoundNode).name === 'string' &&
      Array.isArray((item as ClashBoundNode).bound_vm_ids)
  )
}

export function formatBoundNodesSummary(bound: ClashBoundNode[]): string {
  const preview = bound
    .slice(0, 5)
    .map((item) => `${item.name}（${item.bound_vm_ids.length} 个 VM）`)
    .join('、')
  const extra = bound.length > 5 ? ` 等共 ${bound.length} 个节点` : ''
  return `${preview}${extra}`
}

export function filterClashNodes(
  nodes: ClashNodeItem[],
  query: string,
  protocol: string,
  status: ClashNodeStatusFilter = 'all'
): ClashNodeItem[] {
  const needle = query.trim().toLowerCase()
  return nodes.filter((node) => {
    if (protocol !== 'all' && node.type !== protocol) return false
    if (status === 'imported' && !node.imported) return false
    if (status === 'unimported' && node.imported) return false
    if (!needle) return true
    return (
      node.name.toLowerCase().includes(needle) ||
      node.server.toLowerCase().includes(needle) ||
      node.type.toLowerCase().includes(needle)
    )
  })
}

export function summarizeSelectionDelta(
  nodes: ClashNodeItem[],
  selected: ReadonlySet<string>
) {
  let adding = 0
  let removing = 0
  const removingBound: ClashNodeItem[] = []
  for (const node of nodes) {
    const isSelected = selected.has(node.name)
    if (isSelected && !node.imported) adding++
    if (!isSelected && node.imported) {
      removing++
      if (node.bound_vm_ids?.length) removingBound.push(node)
    }
  }
  return {
    totalSelected: selected.size,
    adding,
    removing,
    removingBound,
  }
}
