import { useEffect, useState } from 'react'
import { KeyRound } from 'lucide-react'
import type { McpState } from '@shared/mcp'
import type { McpApi } from '@shared/types'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n'

/** Temporary access that is active right now. Shows nothing when there is none. */
export function McpAccess({ state, mcp }: { state: McpState; mcp: McpApi }) {
  const t = useT()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(id)
  }, [])
  if (!state.grants.length) return null

  return (
    <section className="rounded-lg border border-caution/40 bg-card">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <KeyRound className="size-4 text-caution" /> {t('Temporary access')}
        </div>
        {state.grants.length > 1 && (
          <Button variant="ghost" size="sm" onClick={() => void Promise.all(state.grants.map((g) => mcp.revokeGrant(g.id)))}>
            {t('Revoke all')}
          </Button>
        )}
      </div>
      <ul>
        {state.grants.map((g) => (
          <li key={g.id} className="flex items-center gap-3 border-t border-border px-4 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate text-foreground">
              {g.clientName} <span className="text-subtle">→</span> {g.serverName}
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {t('{n} min left', { n: Math.max(1, Math.ceil((g.expiresAt - now) / 60_000)) })}
            </span>
            <Button variant="outline" size="sm" onClick={() => void mcp.revokeGrant(g.id)}>
              {t('Revoke')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  )
}
