import { randomUUID } from 'crypto'
import type { ApprovalChoice, ApprovalView, Grant } from '@shared/mcp'

export interface ApprovalRequest {
  kind: 'command' | 'access'
  clientId: string
  clientName: string
  servers: { id: string; name: string }[]
  command: string
  reason?: string
  detail?: string
  rule?: string
}

/** granted: no question was needed, or a grant given meanwhile answered it. */
export type ApprovalOutcome = 'approved' | 'granted' | 'rejected' | 'expired'

interface Pending {
  view: ApprovalView
  req: ApprovalRequest
  timer: NodeJS.Timeout
  settle: (o: ApprovalOutcome) => void
}

export const APPROVAL_TIMEOUT_MS = 120_000
const MAX_PENDING = 20
const GRANT_MS: Partial<Record<ApprovalChoice, number>> = { 'grant-15m': 15 * 60_000, 'grant-1h': 60 * 60_000 }

interface Hooks {
  /** The list of open questions changed. `added` is set when a new one arrived. */
  onPending(pending: ApprovalView[], added?: ApprovalView): void
  /** Temporary access was given, revoked or ran out. */
  onGrants(): void
  /** The user chose "Always allow". */
  onAlways(rule: string): void
}

/** Open approval questions and the temporary access the user gave. In memory only: quitting the app revokes everything. */
export class Approvals {
  private pending: Pending[] = []
  private active: Grant[] = []
  private expiry: NodeJS.Timeout | undefined

  constructor(private readonly hooks: Hooks) {}

  views(): ApprovalView[] {
    return this.pending.map((p) => p.view)
  }

  grants(): Grant[] {
    const now = Date.now()
    return this.active.filter((g) => g.expiresAt > now)
  }

  private covered(req: ApprovalRequest): boolean {
    const live = this.grants()
    return req.servers.every((s) => live.some((g) => g.clientId === req.clientId && g.serverId === s.id))
  }

  request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    if (this.covered(req)) return Promise.resolve('granted')
    if (this.pending.length >= MAX_PENDING) return Promise.resolve('rejected')
    return new Promise((settle) => {
      const createdAt = Date.now()
      const view: ApprovalView = {
        id: randomUUID(),
        kind: req.kind,
        clientName: req.clientName,
        serverNames: req.servers.map((s) => s.name),
        command: req.command,
        reason: req.reason?.trim() || undefined,
        detail: req.detail,
        rule: req.rule,
        createdAt,
        expiresAt: createdAt + APPROVAL_TIMEOUT_MS
      }
      const timer = setTimeout(() => this.finish([view.id], 'expired'), APPROVAL_TIMEOUT_MS)
      this.pending.push({ view, req, timer, settle })
      this.hooks.onPending(this.views(), view)
    })
  }

  /** The user's answer. Ignores unknown ids and choices that were not offered for that question. */
  answer(id: string, choice: ApprovalChoice): void {
    const p = this.pending.find((x) => x.view.id === id)
    if (!p) return
    if (choice === 'deny') return this.finish([id], 'rejected')
    const ms = GRANT_MS[choice]
    if (ms !== undefined) {
      this.grant(p.req, ms)
      this.finish([id], 'approved')
      // the same agent may have asked more questions about these servers in the meantime
      this.finish(
        this.pending.filter((x) => this.covered(x.req)).map((x) => x.view.id),
        'granted'
      )
      return
    }
    if (p.req.kind !== 'command') return
    if (choice === 'always') {
      if (!p.view.rule) return
      this.hooks.onAlways(p.view.rule)
    } else if (choice !== 'once') return
    this.finish([id], 'approved')
  }

  /** Closing the window answers "no" to everything that is open. */
  denyAll(): void {
    this.finish(
      this.pending.map((p) => p.view.id),
      'rejected'
    )
  }

  revoke(grantId: string): void {
    this.setGrants(this.active.filter((g) => g.id !== grantId))
  }

  /** The agent was disabled, changed or deleted: drop its access and its open questions. */
  forgetClient(clientId: string): void {
    this.setGrants(this.active.filter((g) => g.clientId !== clientId))
    this.finish(
      this.pending.filter((p) => p.req.clientId === clientId).map((p) => p.view.id),
      'rejected'
    )
  }

  private grant(req: ApprovalRequest, ms: number): void {
    const expiresAt = Date.now() + ms
    const ids = req.servers.map((s) => s.id)
    const rest = this.active.filter((g) => g.clientId !== req.clientId || !ids.includes(g.serverId))
    this.setGrants([
      ...rest,
      ...req.servers.map((s) => ({
        id: randomUUID(),
        clientId: req.clientId,
        clientName: req.clientName,
        serverId: s.id,
        serverName: s.name,
        expiresAt
      }))
    ])
  }

  private setGrants(next: Grant[]): void {
    const now = Date.now()
    this.active = next.filter((g) => g.expiresAt > now)
    if (this.expiry) clearTimeout(this.expiry)
    this.expiry = this.active.length
      ? setTimeout(() => this.setGrants(this.active), Math.min(...this.active.map((g) => g.expiresAt)) - now + 1)
      : undefined
    this.hooks.onGrants()
  }

  private finish(ids: string[], outcome: ApprovalOutcome): void {
    const done = this.pending.filter((p) => ids.includes(p.view.id))
    if (!done.length) return
    this.pending = this.pending.filter((p) => !ids.includes(p.view.id))
    for (const p of done) {
      clearTimeout(p.timer)
      p.settle(outcome)
    }
    this.hooks.onPending(this.views())
  }
}
