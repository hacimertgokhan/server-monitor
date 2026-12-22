import type { ApprovalView } from '@shared/mcp'
import type { ApprovalApi } from '@shared/types'

/** Sample questions for the browser preview (no Electron). `?access` starts with an access request. */
export function demoApproval(): ApprovalApi {
  const now = Date.now()
  const base = { clientName: 'Claude Code', createdAt: now, expiresAt: now + 120_000 }
  let list: ApprovalView[] = [
    {
      ...base,
      id: '1',
      kind: 'command',
      serverNames: ['web-prod-01'],
      command: 'docker ps --filter name=api && docker restart api',
      detail: 'docker restart api',
      reason: 'The API container is unhealthy after the last deploy.'
    },
    {
      ...base,
      id: '2',
      kind: 'access',
      serverNames: ['web-prod-01', 'db-master'],
      command: '',
      reason: 'Upgrade nginx, reload it and check that every site still answers.'
    },
    {
      ...base,
      id: '3',
      kind: 'command',
      serverNames: ['web-prod-01'],
      command: 'systemctl restart nginx',
      detail: 'systemctl restart nginx',
      rule: '/^systemctl restart nginx$/'
    }
  ]
  if (location.search.includes('access')) list = [list[1], list[0], list[2]]
  const listeners = new Set<(v: ApprovalView[]) => void>()
  return {
    list: async () => list,
    answer: (id) => {
      list = list.filter((v) => v.id !== id)
      listeners.forEach((l) => l(list))
    },
    onChange: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  }
}
