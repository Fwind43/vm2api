import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, RefreshCw, Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  type ClashBoundNode,
  type ClashNodeItem,
  type ClashNodeStatusFilter,
  extractBoundNodes,
  filterClashNodes,
  formatBoundNodesSummary,
  summarizeSelectionDelta,
} from './clash-node-picker-utils'

export type ClashNodePickerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: 'import' | 'manage'
  title: string
  subtitle?: string
  nodes: ClashNodeItem[]
  skippedCount?: number
  initialSelected?: string[]
  loading?: boolean
  refreshing?: boolean
  canRefresh?: boolean
  onRefreshCatalog?: () => void
  submitting?: boolean
  onConfirm: (
    selectedNames: string[],
    opts?: { force?: boolean }
  ) => Promise<void> | void
}

export function ClashNodePicker({
  open,
  onOpenChange,
  mode,
  title,
  subtitle,
  nodes,
  skippedCount = 0,
  initialSelected,
  loading = false,
  refreshing = false,
  canRefresh = false,
  onRefreshCatalog,
  submitting = false,
  onConfirm,
}: ClashNodePickerProps) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [protocol, setProtocol] = useState('all')
  const [statusFilter, setStatusFilter] = useState<ClashNodeStatusFilter>('all')
  const [boundConfirm, setBoundConfirm] = useState<ClashBoundNode[] | null>(
    null
  )
  const initializedRef = useRef(false)

  useEffect(() => {
    if (!open) {
      initializedRef.current = false
      setBoundConfirm(null)
      return
    }
    if (loading || initializedRef.current) return
    initializedRef.current = true
    setSelected(new Set(initialSelected ?? []))
    setQuery('')
    setProtocol('all')
    setStatusFilter('all')
  }, [open, loading, initialSelected])

  const protocolCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const node of nodes) {
      counts.set(node.type, (counts.get(node.type) || 0) + 1)
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]))
  }, [nodes])

  const filtered = useMemo(
    () =>
      filterClashNodes(
        nodes,
        query,
        protocol,
        mode === 'manage' ? statusFilter : 'all'
      ),
    [nodes, query, protocol, mode, statusFilter]
  )

  const delta = useMemo(
    () => summarizeSelectionDelta(nodes, selected),
    [nodes, selected]
  )

  const toggleNode = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const selectFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const node of filtered) next.add(node.name)
      return next
    })
  }

  const invertFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const node of filtered) {
        if (next.has(node.name)) next.delete(node.name)
        else next.add(node.name)
      }
      return next
    })
  }

  const clearFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const node of filtered) next.delete(node.name)
      return next
    })
  }

  const submitSelection = async (force = false) => {
    const names = nodes
      .filter((node) => selected.has(node.name))
      .map((node) => node.name)
    try {
      await onConfirm(names, force ? { force: true } : undefined)
      setBoundConfirm(null)
    } catch (error) {
      const bound = extractBoundNodes(error)
      if (bound.length && !force) {
        setBoundConfirm(bound)
      }
    }
  }

  const canSubmit =
    !loading &&
    !submitting &&
    (mode === 'import'
      ? selected.size > 0
      : delta.adding > 0 || delta.removing > 0)

  const hasFilter =
    query.trim().length > 0 ||
    protocol !== 'all' ||
    (mode === 'manage' && statusFilter !== 'all')

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className='flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-2xl'>
          <DialogHeader className='border-b px-5 pt-5 pb-3 text-start'>
            <div className='flex flex-wrap items-start justify-between gap-2 pe-6'>
              <div className='min-w-0 space-y-1'>
                <DialogTitle className='truncate text-base'>
                  {title}
                </DialogTitle>
                <DialogDescription className='text-xs'>
                  {subtitle ||
                    (mode === 'import'
                      ? '勾选需要导入代理池的节点，未勾选的节点不会占用本地监听端口。'
                      : '勾选要保留或新增的节点，取消勾选将从代理池与 Mihomo 中移除。')}
                  {!loading ? ` · 共 ${nodes.length} 个可用节点` : ''}
                  {skippedCount > 0
                    ? ` · 跳过 ${skippedCount} 个不支持协议`
                    : ''}
                </DialogDescription>
              </div>
              {mode === 'manage' && canRefresh && onRefreshCatalog ? (
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  className='h-7 shrink-0 px-2.5 text-xs'
                  disabled={loading || refreshing || submitting}
                  onClick={onRefreshCatalog}
                >
                  <RefreshCw
                    aria-hidden='true'
                    className={cn('size-3.5', refreshing && 'animate-spin')}
                  />
                  拉取最新列表
                </Button>
              ) : null}
            </div>
          </DialogHeader>

          <div className='space-y-2 border-b bg-muted/20 px-5 py-3'>
            <div className='flex flex-wrap items-center gap-2'>
              <div className='relative min-w-[180px] flex-1'>
                <Search
                  aria-hidden='true'
                  className='pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground'
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder='搜索节点名、主机或协议...'
                  className='h-8 ps-8 pe-7 text-xs'
                  disabled={loading}
                />
                {query ? (
                  <button
                    type='button'
                    onClick={() => setQuery('')}
                    aria-label='清空搜索'
                    className='absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground'
                  >
                    <X className='size-3.5' />
                  </button>
                ) : null}
              </div>

              <Select
                value={protocol}
                onValueChange={setProtocol}
                disabled={loading || protocolCounts.length <= 1}
              >
                <SelectTrigger
                  size='sm'
                  className='h-8 w-[140px] text-xs'
                  aria-label='按协议筛选'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align='end'>
                  <SelectItem value='all'>全部协议 ({nodes.length})</SelectItem>
                  {protocolCounts.map(([type, count]) => (
                    <SelectItem key={type} value={type}>
                      {type} ({count})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className='flex flex-wrap items-center justify-between gap-2 text-xs'>
              <div className='flex flex-wrap items-center gap-1'>
                {mode === 'manage' ? (
                  <div className='me-2 inline-flex rounded-md border bg-background p-0.5'>
                    {(
                      [
                        ['all', '全部'],
                        ['imported', '已导入'],
                        ['unimported', '未导入'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type='button'
                        onClick={() => setStatusFilter(key)}
                        className={cn(
                          'rounded px-2 py-0.5 text-[11px] font-medium transition-colors',
                          statusFilter === key
                            ? 'bg-primary text-primary-foreground'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : null}
                <span className='text-[11px] text-muted-foreground'>
                  当前显示 {filtered.length} / {nodes.length}
                </span>
              </div>

              <div className='flex flex-wrap items-center gap-1'>
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  className='h-6 px-2 text-[11px]'
                  disabled={loading || !filtered.length}
                  onClick={selectFiltered}
                >
                  全选当前
                </Button>
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  className='h-6 px-2 text-[11px]'
                  disabled={loading || !filtered.length}
                  onClick={invertFiltered}
                >
                  反选
                </Button>
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  className='h-6 px-2 text-[11px]'
                  disabled={loading || !filtered.length}
                  onClick={clearFiltered}
                >
                  清空当前
                </Button>
              </div>
            </div>
          </div>

          <div className='min-h-[220px] flex-1 overflow-y-auto px-3 py-2'>
            {loading ? (
              <div className='flex h-48 items-center justify-center gap-2 text-xs text-muted-foreground'>
                <Loader2 className='size-4 animate-spin' />
                正在加载节点列表…
              </div>
            ) : !filtered.length ? (
              <div className='flex h-48 flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground'>
                <p>
                  {nodes.length
                    ? '没有符合当前筛选条件的节点。'
                    : '该订阅暂无可用节点。'}
                </p>
                {hasFilter ? (
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    className='h-7 text-xs'
                    onClick={() => {
                      setQuery('')
                      setProtocol('all')
                      setStatusFilter('all')
                    }}
                  >
                    重置筛选
                  </Button>
                ) : null}
              </div>
            ) : (
              <ul className='space-y-1'>
                {filtered.map((node) => {
                  const checked = selected.has(node.name)
                  const boundCount = node.bound_vm_ids?.length || 0
                  const missingFromCatalog =
                    node.in_catalog === false || node.retired === true
                  return (
                    <li key={node.name}>
                      <label
                        className={cn(
                          'flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 transition-colors',
                          checked
                            ? 'border-primary/40 bg-primary/5'
                            : 'border-transparent hover:bg-muted/50'
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={() => toggleNode(node.name)}
                          className='mt-0.5'
                          aria-label={`选择节点 ${node.name}`}
                        />
                        <div className='min-w-0 flex-1 space-y-0.5'>
                          <div className='flex flex-wrap items-center gap-1.5'>
                            <span
                              className='min-w-0 truncate text-xs font-medium'
                              title={node.name}
                            >
                              {node.name}
                            </span>
                            <Badge
                              variant='secondary'
                              className='h-4 px-1.5 font-mono text-[10px] uppercase'
                            >
                              {node.type}
                            </Badge>
                            {mode === 'manage' && node.imported ? (
                              <Badge
                                variant='outline'
                                className='h-4 border-emerald-500/40 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-400'
                              >
                                已导入
                              </Badge>
                            ) : null}
                            {boundCount > 0 ? (
                              <Badge
                                variant='outline'
                                className='h-4 border-amber-500/40 px-1.5 text-[10px] text-amber-700 dark:text-amber-400'
                              >
                                已绑 {boundCount} VM
                              </Badge>
                            ) : null}
                            {missingFromCatalog ? (
                              <Badge
                                variant='destructive'
                                className='h-4 px-1.5 text-[10px]'
                              >
                                订阅已移除
                              </Badge>
                            ) : null}
                          </div>
                          <p className='truncate font-mono text-[11px] text-muted-foreground'>
                            {node.server}:{node.port}
                          </p>
                        </div>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <DialogFooter className='flex-row flex-wrap items-center justify-between gap-2 border-t px-5 py-3 sm:justify-between'>
            <div className='flex flex-wrap items-center gap-2 text-xs text-muted-foreground'>
              {mode === 'import' ? (
                <span>
                  已选{' '}
                  <strong className='text-foreground'>{selected.size}</strong> /{' '}
                  {nodes.length} 个节点
                </span>
              ) : (
                <>
                  <span>
                    保留{' '}
                    <strong className='text-foreground'>
                      {delta.totalSelected}
                    </strong>{' '}
                    个
                  </span>
                  {delta.adding > 0 ? (
                    <span className='font-medium text-emerald-700 dark:text-emerald-400'>
                      +{delta.adding} 新增
                    </span>
                  ) : null}
                  {delta.removing > 0 ? (
                    <span className='font-medium text-destructive'>
                      -{delta.removing} 移除
                    </span>
                  ) : null}
                  {delta.removingBound.length > 0 ? (
                    <span className='text-amber-700 dark:text-amber-400'>
                      （含 {delta.removingBound.length} 个已绑 VM）
                    </span>
                  ) : null}
                </>
              )}
            </div>
            <div className='flex items-center gap-2'>
              <Button
                type='button'
                variant='outline'
                size='sm'
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                取消
              </Button>
              <Button
                type='button'
                size='sm'
                disabled={!canSubmit}
                onClick={() => void submitSelection(false)}
              >
                {submitting ? (
                  <Loader2 aria-hidden='true' className='animate-spin' />
                ) : null}
                {mode === 'import'
                  ? `导入已选 (${selected.size})`
                  : delta.totalSelected === 0 && delta.removing > 0
                    ? `移除全部 (${delta.removing})`
                    : '应用变更'}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!boundConfirm}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setBoundConfirm(null)
        }}
        title='确认解绑并移除节点'
        desc={
          boundConfirm
            ? `以下待移除节点正被 VM 使用：${formatBoundNodesSummary(boundConfirm)}。确认后将先解绑相关 VM 并停止其出口容器，再移除节点。`
            : ''
        }
        confirmText='强制解绑并移除'
        cancelBtnText='取消'
        destructive
        isLoading={submitting}
        handleConfirm={() => {
          void submitSelection(true)
        }}
      />
    </>
  )
}
