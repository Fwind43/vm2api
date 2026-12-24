import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import { ClashImportPanel } from './clash-import-panel'
import {
  extractBoundNodes,
  filterClashNodes,
  formatBoundNodesSummary,
} from './clash-node-picker-utils'

function render(
  overrides: Record<string, unknown> = {},
  configured = true,
  standalone = false
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  client.setQueryData(['panel', 'clash-subscriptions'], {
    configured,
    sources: [
      {
        id: 'source-1',
        name: 'airport',
        nodes: 2,
        total_nodes: 2,
        selective: false,
        has_url: true,
        auto_refresh: true,
        refresh_interval_minutes: 360,
        last_success_at: null,
        next_refresh_at: null,
        last_error: null,
        ...overrides,
      },
    ],
  })
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ClashImportPanel standalone={standalone} />
      </QueryClientProvider>
    )
  } finally {
    client.clear()
  }
}

describe('saved Clash subscription controls', () => {
  it('renders refresh, pause and interval controls without a saved URL field', () => {
    const html = render()
    expect(html).toContain('\u7acb\u5373\u66f4\u65b0')
    expect(html).toContain('\u6682\u505c\u81ea\u52a8\u66f4\u65b0')
    expect(html).toContain('value="360"')
    expect(html).toContain('min="15"')
    expect(html).toContain('max="10080"')
    expect(html).not.toContain('value="https://')
  })

  it('shows resume and the bound-node protection message', () => {
    const html = render({
      auto_refresh: false,
      last_error: 'bound_nodes_changed',
    })
    expect(html).toContain('\u5f00\u542f\u81ea\u52a8\u66f4\u65b0')
    expect(html).toContain('\u5df2\u4fdd\u7559\u65e7\u914d\u7f6e')
    expect(html).toContain('\u624b\u52a8\u91cd\u5bfc\u5165')
  })

  it('asks legacy/YAML sources to save a URL by reimporting once', () => {
    const html = render({ has_url: false, auto_refresh: false })
    expect(html).toContain('\u91cd\u65b0\u5bfc\u5165\u94fe\u63a5\u4e00\u6b21')
    expect(html).not.toContain('\u7acb\u5373\u66f4\u65b0')
  })

  it('disables immediate refresh when the sidecar is not configured', () => {
    const html = render({}, false)
    const refreshButton = html
      .match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
      ?.find((button) => button.includes('\u7acb\u5373\u66f4\u65b0'))
    expect(refreshButton).toMatch(/\sdisabled=""/)
  })

  it('renders two-step preview import, node selection and subscription delete actions', () => {
    const html = render({
      nodes: 3,
      catalog_nodes: 48,
      selective: true,
    })
    expect(html).toContain('预览并选择节点')
    expect(html).toContain('直接导入全部')
    expect(html).toContain('按需选择')
    expect(html).toContain('已选 3 / 48 个节点')
    expect(html).toContain('选择节点')
    expect(html).toContain('删除订阅')
  })

  it('places saved subscriptions ahead of the import form in standalone mode', () => {
    const html = render({}, true, true)
    const savedIndex = html.indexOf('已保存的订阅')
    const formIndex = html.indexOf('添加 / 更新 Clash 订阅')
    expect(savedIndex).toBeGreaterThan(-1)
    expect(formIndex).toBeGreaterThan(savedIndex)
  })
})

describe('clash node picker helpers', () => {
  it('extracts bound node details from 409 clash_bound_nodes ApiError', () => {
    const err = new ApiError('冲突', 409, {
      code: 'clash_bound_nodes',
      details: {
        bound: [
          { name: 'JP-01', bound_vm_ids: ['vm-01', 'vm-02'], proxy_id: 'p1' },
          { name: 'US-01', bound_vm_ids: ['vm-03'], proxy_id: 'p2' },
        ],
      },
    })
    const bound = extractBoundNodes(err)
    expect(bound).toHaveLength(2)
    expect(formatBoundNodesSummary(bound)).toBe(
      'JP-01（2 个 VM）、US-01（1 个 VM）'
    )
  })

  it('returns empty list for non-matching errors', () => {
    expect(extractBoundNodes(new Error('network'))).toEqual([])
    expect(
      extractBoundNodes(
        new ApiError('bad', 400, { code: 'invalid_payload', details: {} })
      )
    ).toEqual([])
  })

  it('filters nodes by query, protocol and import status', () => {
    const nodes = [
      {
        name: 'JP-Tokyo-01',
        type: 'vless',
        server: 'jp1.example.com',
        port: 443,
        imported: true,
      },
      {
        name: 'US-West-02',
        type: 'ss',
        server: 'us2.example.com',
        port: 8443,
        imported: false,
      },
      {
        name: 'JP-Osaka-03',
        type: 'ss',
        server: 'jp3.example.com',
        port: 443,
        imported: false,
      },
    ]
    expect(
      filterClashNodes(nodes, 'jp', 'all', 'all').map((n) => n.name)
    ).toEqual(['JP-Tokyo-01', 'JP-Osaka-03'])
    expect(
      filterClashNodes(nodes, 'jp', 'ss', 'unimported').map((n) => n.name)
    ).toEqual(['JP-Osaka-03'])
    expect(
      filterClashNodes(nodes, '', 'all', 'imported').map((n) => n.name)
    ).toEqual(['JP-Tokyo-01'])
  })
})
