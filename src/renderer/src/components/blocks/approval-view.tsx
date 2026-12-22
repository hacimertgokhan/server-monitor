import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Bot, Clock, KeyRound, ListPlus, Server, TerminalSquare } from 'lucide-react'
import type { ApprovalChoice, ApprovalView as View } from '@shared/mcp'
import type { ApprovalApi } from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/** Buttons stay off for a moment when a question appears, so a click or key meant for something else cannot answer it. */
const ARM_MS = 700

/** The command with the part that needs approval highlighted. */
function Command({ view }: { view: View }) {
  const at = view.detail ? view.command.indexOf(view.detail) : -1
  const whole = at === 0 && view.detail?.length === view.command.length
  return (
    <pre className="min-h-16 flex-1 select-text overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-card p-3 font-mono text-[13px] leading-5 text-foreground">
      {at < 0 || whole || !view.detail ? (
        view.command
      ) : (
        <>
          <span className="text-muted-foreground">{view.command.slice(0, at)}</span>
          <mark className="rounded-sm bg-caution/15 text-caution">{view.detail}</mark>
          <span className="text-muted-foreground">{view.command.slice(at + view.detail.length)}</span>
        </>
      )}
    </pre>
  )
}

function Question({ view, waiting, answer }: { view: View; waiting: number; answer: (c: ApprovalChoice) => void }) {
  const t = useT()
  const [now, setNow] = useState(() => Date.now())
  const [armed, setArmed] = useState(false)
  const access = view.kind === 'access'

  useEffect(() => {
    const arm = setTimeout(() => setArmed(true), ARM_MS)
    const tick = setInterval(() => setNow(Date.now()), 500)
    return () => {
      clearTimeout(arm)
      clearInterval(tick)
    }
  }, [])

  useEffect(() => {
    if (!armed) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (e.key === 'Escape') answer('deny')
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !access) {
        e.preventDefault()
        answer('once')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [armed, access, answer])

  const left = Math.max(0, Math.ceil((view.expiresAt - now) / 1000))
  const share = Math.max(0, Math.min(1, (view.expiresAt - now) / (view.expiresAt - view.createdAt)))
  const inCommand = !!view.detail && view.command.includes(view.detail)

  const choice = (c: ApprovalChoice, label: ReactNode, variant: 'default' | 'outline' | 'destructive', className?: string): ReactNode => (
    <Button variant={variant} disabled={!armed} onClick={() => answer(c)} className={className}>
      {label}
    </Button>
  )

  return (
    <div className="flex h-full flex-col" role="alertdialog" aria-labelledby="question">
      <div className="h-0.5 bg-muted" aria-hidden>
        <div
          className={cn('h-full transition-[width] duration-500 ease-linear', left <= 20 ? 'bg-bad' : 'bg-dim')}
          style={{ width: `${share * 100}%` }}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
        <header className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
            {access ? <KeyRound className="size-5" /> : <TerminalSquare className="size-5" />}
          </span>
          <div className="min-w-0 flex-1">
            <h1 id="question" className="text-base font-semibold leading-6 text-foreground">
              {access
                ? t('{agent} asks for temporary access', { agent: view.clientName })
                : t('{agent} wants to run a command', { agent: view.clientName })}
            </h1>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {view.serverNames.map((s) => (
                <Badge key={s} className="py-1">
                  <Server className="size-3" /> {s}
                </Badge>
              ))}
            </div>
          </div>
          <div className="shrink-0 text-right text-xs text-subtle">
            <div className="font-mono tabular-nums">{t('{n} s left', { n: left })}</div>
            {waiting > 0 && <div className="mt-1 text-caution">{t('{n} more waiting', { n: waiting })}</div>}
          </div>
        </header>

        {!access && <Command view={view} />}

        {view.reason && (
          <div className="flex gap-2.5 text-sm leading-5">
            <Bot className="mt-0.5 size-4 shrink-0 text-subtle" />
            <p className="min-w-0 select-text break-words text-foreground">
              <span className="text-subtle">{t('The agent says:')}</span> {view.reason}
            </p>
          </div>
        )}

        <p className="text-xs leading-5 text-muted-foreground">
          {access
            ? t(
                'While access lasts, this agent runs commands on these servers without asking. The deny list still applies, and you can revoke access at any time under Agents (MCP).'
              )
            : view.serverNames.length > 1
              ? t('The command runs on every server listed above.')
              : view.detail && !inCommand
                ? t('Asking because it uses something that cannot be checked: {what}.', { what: t(view.detail) })
                : t('Asking because it is not on your allow list and is not known to be read-only.')}
        </p>
      </div>

      <footer className="space-y-3 border-t border-border bg-popover p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="size-3.5" />
            {access ? t('Allow access for') : t('Stop asking for this agent on this server for')}
          </span>
          {choice('grant-15m', t('15 minutes'), 'outline', 'h-8 px-3 text-xs')}
          {choice('grant-1h', t('1 hour'), 'outline', 'h-8 px-3 text-xs')}
        </div>
        <div className="flex items-center gap-2">
          {choice('deny', t('Deny'), 'destructive')}
          <span className="flex-1" />
          {view.rule && (
            <Button
              variant="outline"
              disabled={!armed}
              onClick={() => answer('always')}
              title={t('Adds exactly this command to the allow list, for every agent and server.')}
            >
              <ListPlus /> {t('Always allow this command')}
            </Button>
          )}
          {!access && choice('once', t('Allow once'), 'default')}
        </div>
      </footer>
    </div>
  )
}

export function ApprovalView({ api }: { api: ApprovalApi }) {
  const [views, setViews] = useState<View[]>([])
  useEffect(() => {
    const off = api.onChange(setViews)
    void api.list().then(setViews)
    return off
  }, [api])
  const view = views[0]
  if (!view) return null
  return <Question key={view.id} view={view} waiting={views.length - 1} answer={(c) => api.answer(view.id, c)} />
}
