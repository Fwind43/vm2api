import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ListChecks, Loader2, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ClashNodePicker } from './clash-node-picker'
import {
  extractBoundNodes,
  formatBoundNodesSummary,
  type ClashBoundNode,
  type ClashNodeItem,
} from './clash-node-picker-utils'
import { useRefreshProxies } from './queries'

type Source = {
  id: string
  name: string
  nodes: number
  catalog_nodes?: number
  selective?: boolean
  has_url: boolean
  auto_refresh: boolean
  refresh_interval_minutes: number
  last_success_at: string | null
  next_refresh_at: string | null
  last_error: string | null
}
type Status = { configured: boolean; sources: Source[] }
type SourceAction = {
  action: 'refresh' | 'configure'
  source_id: string
  auto_refresh?: boolean
  refresh_interval_minutes?: number
}
type PreviewResult = {
  preview_id: string
  total: number
  skipped: { name: string; reason: string }[]
  nodes: ClashNodeItem[]
}
type NodesResult = {
  source_id: string
  name: string
  has_url: boolean
  selective: boolean
  nodes: ClashNodeItem[]
}
type SelectResult = {
  added: number
  kept: number
  removed: number
}
type DeleteResult = {
  deleted: boolean
  removed_nodes: number
}
const timeLabel = (time: string | null) =>
  time ? new Date(time).toLocaleString() : '—'

function SourceRow({
  source,
  pending,
  onAction,
  onManageNodes,
  onDelete,
}: {
  source: Source
  pending: boolean
  onAction: (action: SourceAction) => void
  onManageNodes: (source: Source) => void
  onDelete: (source: Source) => void
}) {
  const [interval, setInterval] = useState(
    String(source.refresh_interval_minutes)
  )
  const minutes = Number(interval)
  const configure = (enabled: boolean) =>
    onAction({
      action: 'configure',
      source_id: source.id,
      auto_refresh: enabled,
      refresh_interval_minutes: minutes,
    })
  const nodeCountLabel =
    typeof source.catalog_nodes === 'number' && source.catalog_nodes > 0
      ? `已选 ${source.nodes} / ${source.catalog_nodes} 个节点`
      : `${source.nodes} 个节点`
  return (
    <li className='space-y-2 rounded-lg border bg-card p-3'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div className='flex flex-wrap items-center gap-1.5 text-foreground'>
          <span className='font-medium'>{source.name}</span>
          <span className='text-muted-foreground'>· {nodeCountLabel}</span>
          {source.selective ? (
            <Badge variant='secondary' className='h-4 px-1.5 text-[10px]'>
              按需选择
            </Badge>
          ) : null}
          <span className='text-muted-foreground'>
            · {source.auto_refresh ? '自动更新已开启' : '自动更新已关闭'}
          </span>
        </div>
        <div className='flex items-center gap-1.5'>
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 px-2 text-xs'
            disabled={pending}
            onClick={() => onManageNodes(source)}
          >
            <ListChecks aria-hidden='true' className='size-3.5' />
            选择节点
          </Button>
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive'
            disabled={pending}
            onClick={() => onDelete(source)}
          >
            <Trash2 aria-hidden='true' className='size-3.5' />
            删除订阅
          </Button>
        </div>
      </div>
      {source.has_url ? (
        <>
          <div>
            上次成功：{timeLabel(source.last_success_at)}；下次更新：
            {timeLabel(source.next_refresh_at)}
          </div>
          {source.last_error ? (
            <p role='alert' className='text-destructive'>
              {source.last_error === 'bound_nodes_changed'
                ? '在用节点配置变化，已保留旧配置；请确认后手动重导入。'
                : '更新失败，已保留旧配置；开启自动更新时将于15分钟后重试。'}
            </p>
          ) : null}
          <div className='flex flex-wrap items-center gap-2'>
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={pending}
              onClick={() =>
                onAction({ action: 'refresh', source_id: source.id })
              }
            >
              立即更新
            </Button>
            <Input
              type='number'
              min={15}
              max={10080}
              step={1}
              className='h-8 w-24'
              aria-label={`${source.name} 更新间隔（分钟）`}
              value={interval}
              onChange={(e) => setInterval(e.target.value)}
            />
            <span>分钟</span>
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={
                pending ||
                !Number.isInteger(minutes) ||
                minutes < 15 ||
                minutes > 10080
              }
              onClick={() => configure(source.auto_refresh)}
            >
              保存间隔
            </Button>
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={
                pending ||
                !Number.isInteger(minutes) ||
                minutes < 15 ||
                minutes > 10080
              }
              onClick={() => configure(!source.auto_refresh)}
            >
              {source.auto_refresh ? '暂停自动更新' : '开启自动更新'}
            </Button>
          </div>
        </>
      ) : (
        <p>旧订阅或 YAML 导入未保存链接，请使用相同名称重新导入链接一次。</p>
      )}
    </li>
  )
}
type Result = {
  added: number
  updated: number
  retained_disabled: number
  skipped: { name: string; reason: string }[]
}

export function ClashImportPanel({
  standalone = false,
}: {
  standalone?: boolean
} = {}) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [yaml, setYaml] = useState('')
  const [fileError, setFileError] = useState('')
  const [previewState, setPreviewState] = useState<{
    open: boolean
    data: PreviewResult | null
  }>({ open: false, data: null })
  const [manageState, setManageState] = useState<{
    open: boolean
    source: Source | null
    data: NodesResult | null
  }>({ open: false, source: null, data: null })
  const [deleteTarget, setDeleteTarget] = useState<Source | null>(null)
  const [deleteBoundConfirm, setDeleteBoundConfirm] = useState<
    ClashBoundNode[] | null
  >(null)

  const refresh = useRefreshProxies()
  const status = useQuery({
    queryKey: ['panel', 'clash-subscriptions'],
    queryFn: () => api<Status>('/api/panel/proxies/clash'),
    refetchInterval: 60000,
  })

  const previewMutation = useMutation({
    mutationFn: () =>
      api<PreviewResult>('/api/panel/proxies/clash', {
        method: 'POST',
        body: JSON.stringify({
          action: 'preview',
          ...(url.trim() ? { url: url.trim() } : { yaml }),
        }),
      }),
    onSuccess: (result) => {
      setPreviewState({ open: true, data: result })
    },
  })

  const mutation = useMutation({
    mutationFn: (opts?: {
      preview_id?: string
      selected_names?: string[]
      force?: boolean
    }) =>
      api<Result>('/api/panel/proxies/clash', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          ...(opts?.preview_id
            ? {
                preview_id: opts.preview_id,
                selected_names: opts.selected_names,
              }
            : url.trim()
              ? { url: url.trim() }
              : { yaml }),
          ...(opts?.force ? { force: true } : {}),
        }),
      }),
    onSuccess: (result) => {
      toast.success(
        `新增 ${result.added}，更新 ${result.updated}，停用缺失节点 ${result.retained_disabled}`
      )
      setPreviewState({ open: false, data: null })
      setUrl('')
      setYaml('')
      void refresh()
      void status.refetch()
    },
  })

  const nodesMutation = useMutation({
    mutationFn: (vars: { source: Source; refresh?: boolean }) =>
      api<NodesResult>('/api/panel/proxies/clash', {
        method: 'POST',
        body: JSON.stringify({
          action: 'nodes',
          source_id: vars.source.id,
          ...(vars.refresh ? { refresh: true } : {}),
        }),
      }),
    onSuccess: (result, vars) => {
      setManageState({ open: true, source: vars.source, data: result })
      if (vars.refresh) {
        toast.success(`已拉取最新节点列表（共 ${result.nodes.length} 个）`)
      }
    },
    onError: (error) => {
      toast.error(error.message)
      setManageState((prev) =>
        prev.data ? prev : { open: false, source: null, data: null }
      )
    },
  })

  const selectMutation = useMutation({
    mutationFn: (vars: {
      source_id: string
      selected_names: string[]
      force?: boolean
    }) =>
      api<SelectResult>('/api/panel/proxies/clash', {
        method: 'POST',
        body: JSON.stringify({
          action: 'select',
          source_id: vars.source_id,
          selected_names: vars.selected_names,
          ...(vars.force ? { force: true } : {}),
        }),
      }),
    onSuccess: (result) => {
      toast.success(
        `已更新节点：新增 ${result.added}，保留 ${result.kept}，移除 ${result.removed}`
      )
      setManageState({ open: false, source: null, data: null })
      void refresh()
      void status.refetch()
    },
    onError: (error) => {
      if (!extractBoundNodes(error).length) {
        toast.error(error.message)
      }
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (vars: { source_id: string; force?: boolean }) =>
      api<DeleteResult>('/api/panel/proxies/clash', {
        method: 'POST',
        body: JSON.stringify({
          action: 'delete',
          source_id: vars.source_id,
          ...(vars.force ? { force: true } : {}),
        }),
      }),
    onSuccess: (result) => {
      toast.success(`订阅已删除，共移除 ${result.removed_nodes} 个代理节点`)
      setDeleteTarget(null)
      setDeleteBoundConfirm(null)
      void refresh()
      void status.refetch()
    },
    onError: (error, vars) => {
      const bound = extractBoundNodes(error)
      if (bound.length && !vars.force) {
        setDeleteBoundConfirm(bound)
        return
      }
      toast.error(error.message)
    },
  })

  const sourceMutation = useMutation({
    mutationFn: (action: SourceAction) =>
      api('/api/panel/proxies/clash', {
        method: 'POST',
        body: JSON.stringify(action),
      }),
    onSuccess: (_, action) => {
      toast.success(
        action.action === 'refresh' ? '订阅已更新' : '自动更新设置已保存'
      )
      void refresh()
      void status.refetch()
    },
    onError: () => {
      void status.refetch()
    },
  })

  const anyPending =
    previewMutation.isPending ||
    mutation.isPending ||
    sourceMutation.isPending ||
    selectMutation.isPending ||
    deleteMutation.isPending

  const openManageNodes = (source: Source) => {
    setManageState({ open: true, source, data: null })
    nodesMutation.mutate({ source, refresh: false })
  }

  const savedSourcesBlock = status.data?.sources.length ? (
    <div className='space-y-2'>
      <div className='flex items-center justify-between'>
        <h4 className='text-xs font-semibold text-foreground'>
          已保存的订阅（{status.data.sources.length}）
        </h4>
      </div>
      <ul className='space-y-2 text-xs text-muted-foreground'>
        {status.data.sources.map((s) => (
          <SourceRow
            key={s.id}
            source={s}
            pending={anyPending || !status.data.configured}
            onAction={(action) => sourceMutation.mutate(action)}
            onManageNodes={openManageNodes}
            onDelete={(source) => {
              setDeleteBoundConfirm(null)
              setDeleteTarget(source)
            }}
          />
        ))}
      </ul>
    </div>
  ) : null

  const importError =
    fileError || previewMutation.error?.message || mutation.error?.message

  const addFormBlock = (
    <div className='space-y-3'>
      <div>
        <h3 className='text-sm font-semibold'>
          {standalone ? '添加 / 更新 Clash 订阅' : 'Clash 订阅'}
        </h3>
        <p className='mt-1 text-xs text-muted-foreground'>
          节点经 Mihomo 转为独立 SOCKS5
          出口。推荐先「预览并选择节点」再按需导入，
          相同订阅名称再次导入即更新，已有绑定不会切换到其他节点。
        </p>
      </div>
      <Input
        aria-label='订阅名称'
        placeholder='订阅名称（相同名称用于更新）'
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={64}
      />
      <Input
        aria-label='Clash 订阅链接'
        type='password'
        autoComplete='off'
        placeholder='Clash YAML 订阅链接（服务端下载）'
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <p className='text-xs text-muted-foreground'>
        链接将在服务端保存（不回显），新订阅默认每6小时更新，重启后继续。
        按需选择的订阅自动更新时仅同步已选节点，不会复活未选或已删节点。
      </p>
      <div className='text-xs text-muted-foreground'>
        或上传 / 粘贴 YAML（最多 2 MiB，500 个节点）
      </div>
      <Input
        aria-label='上传 Clash YAML'
        type='file'
        accept='.yaml,.yml,.txt'
        onChange={async (e) => {
          const file = e.target.files?.[0]
          if (!file) return
          if (file.size > 2 * 1024 * 1024) {
            setFileError('文件不能超过 2 MiB')
            return
          }
          try {
            setYaml(await file.text())
            setUrl('')
            setFileError('')
          } catch {
            setFileError('无法读取文件')
          }
        }}
      />
      <Textarea
        aria-label='Clash YAML 内容'
        value={yaml}
        onChange={(e) => setYaml(e.target.value)}
        placeholder={
          'proxies:\n  - name: node-1\n    type: ss\n    server: example.com\n    port: 443\n    cipher: aes-128-gcm\n    password: ...'
        }
        className='min-h-32 font-mono text-xs'
      />
      <p className='text-xs text-muted-foreground'>
        只读取 proxies 节点，不导入规则、DNS 或脚本。不支持仅含 proxy-providers
        的配置或 Base64 通用订阅；请使用机场的 Clash/Mihomo 格式。
      </p>
      {importError ? (
        <p role='alert' className='text-xs text-destructive'>
          {importError}
        </p>
      ) : null}
      {mutation.data?.skipped.length ? (
        <p className='text-xs text-muted-foreground'>
          跳过 {mutation.data.skipped.length} 个不支持的节点：
          {mutation.data.skipped.map((n) => n.name).join('、')}
        </p>
      ) : null}
      <div className='flex flex-wrap items-center gap-2'>
        <Button
          type='button'
          onClick={() => previewMutation.mutate()}
          disabled={
            !status.data?.configured ||
            anyPending ||
            !name.trim() ||
            (!url.trim() && !yaml.trim())
          }
        >
          {previewMutation.isPending ? (
            <Loader2 aria-hidden='true' className='animate-spin' />
          ) : (
            <ListChecks aria-hidden='true' />
          )}
          {previewMutation.isPending ? '正在拉取节点…' : '预览并选择节点'}
        </Button>
        <Button
          type='button'
          variant='outline'
          onClick={() => mutation.mutate(undefined)}
          disabled={
            !status.data?.configured ||
            anyPending ||
            !name.trim() ||
            (!url.trim() && !yaml.trim())
          }
        >
          {mutation.isPending && !previewState.open
            ? '正在导入…'
            : '直接导入全部'}
        </Button>
      </div>
    </div>
  )

  return (
    <section
      className={cn('space-y-4', !standalone && 'border-t pt-4')}
      aria-label='Clash 订阅'
    >
      {status.isPending ? <p className='text-xs'>检查 Mihomo 配置…</p> : null}
      {status.error ? (
        <p role='alert' className='text-xs text-destructive'>
          {status.error.message}
        </p>
      ) : null}
      {status.data && !status.data.configured ? (
        <p role='alert' className='text-xs text-muted-foreground'>
          尚未配置 Mihomo。请按 docs/CLASH.md 启动专用内核并设置
          VM2API_CLASH_CONTROLLER / VM2API_CLASH_SECRET。
        </p>
      ) : null}
      {sourceMutation.error ? (
        <p role='alert' className='text-xs text-destructive'>
          {sourceMutation.error.message}
        </p>
      ) : null}

      {standalone ? (
        <>
          {savedSourcesBlock}
          <div className={cn(savedSourcesBlock && 'border-t pt-4')}>
            {addFormBlock}
          </div>
        </>
      ) : (
        <>
          {addFormBlock}
          {savedSourcesBlock}
        </>
      )}

      <ClashNodePicker
        open={previewState.open}
        onOpenChange={(open) => {
          if (!open) setPreviewState({ open: false, data: null })
        }}
        mode='import'
        title={`从「${name.trim() || '新订阅'}」选择导入节点`}
        nodes={previewState.data?.nodes ?? []}
        skippedCount={previewState.data?.skipped.length ?? 0}
        initialSelected={[]}
        submitting={mutation.isPending}
        onConfirm={async (selectedNames, opts) => {
          if (!previewState.data) return
          await mutation.mutateAsync({
            preview_id: previewState.data.preview_id,
            selected_names: selectedNames,
            force: opts?.force,
          })
        }}
      />

      <ClashNodePicker
        open={manageState.open}
        onOpenChange={(open) => {
          if (!open) setManageState({ open: false, source: null, data: null })
        }}
        mode='manage'
        title={`管理订阅节点：${manageState.source?.name || ''}`}
        nodes={manageState.data?.nodes ?? []}
        initialSelected={
          manageState.data?.nodes
            .filter((n) => n.imported)
            .map((n) => n.name) ?? []
        }
        loading={nodesMutation.isPending && !manageState.data}
        refreshing={nodesMutation.isPending && !!manageState.data}
        canRefresh={!!manageState.source?.has_url}
        onRefreshCatalog={() => {
          if (manageState.source) {
            nodesMutation.mutate({ source: manageState.source, refresh: true })
          }
        }}
        submitting={selectMutation.isPending}
        onConfirm={async (selectedNames, opts) => {
          if (!manageState.source) return
          await selectMutation.mutateAsync({
            source_id: manageState.source.id,
            selected_names: selectedNames,
            force: opts?.force,
          })
        }}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null)
            setDeleteBoundConfirm(null)
          }
        }}
        title={
          deleteBoundConfirm
            ? `强制删除订阅「${deleteTarget?.name || ''}」`
            : `删除订阅「${deleteTarget?.name || ''}」`
        }
        desc={
          deleteBoundConfirm
            ? `该订阅下有以下节点正被 VM 使用：${formatBoundNodesSummary(deleteBoundConfirm)}。确认后将先解绑相关 VM 并停止其出口容器，再删除订阅及全部节点。`
            : `将删除订阅「${deleteTarget?.name || ''}」及其已导入的 ${deleteTarget?.nodes ?? 0} 个代理节点，并释放对应 Mihomo 监听端口。此操作不可撤销。`
        }
        confirmText={deleteBoundConfirm ? '强制解绑并删除订阅' : '删除订阅'}
        cancelBtnText='取消'
        destructive
        isLoading={deleteMutation.isPending}
        handleConfirm={() => {
          if (!deleteTarget) return
          deleteMutation.mutate({
            source_id: deleteTarget.id,
            force: !!deleteBoundConfirm,
          })
        }}
      />
    </section>
  )
}
