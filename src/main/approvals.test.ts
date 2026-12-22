import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APPROVAL_TIMEOUT_MS, Approvals } from './approvals'
import type { ApprovalRequest } from './approvals'

const web = { id: 's-web', name: 'web' }
const db = { id: 's-db', name: 'db' }
const req = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  kind: 'command',
  clientId: 'c1',
  clientName: 'Claude',
  servers: [web],
  command: 'docker restart web',
  ...over
})

let hooks: { onPending: ReturnType<typeof vi.fn>; onGrants: ReturnType<typeof vi.fn>; onAlways: ReturnType<typeof vi.fn> }
let a: Approvals
beforeEach(() => {
  vi.useFakeTimers()
  hooks = { onPending: vi.fn(), onGrants: vi.fn(), onAlways: vi.fn() }
  a = new Approvals(hooks as never)
})
afterEach(() => vi.useRealTimers())
const firstId = (): string => a.views()[0].id

describe('Approvals', () => {
  it('once: approves this command only', async () => {
    const p = a.request(req())
    a.answer(firstId(), 'once')
    expect(await p).toBe('approved')
    void a.request(req())
    expect(a.views()).toHaveLength(1)
  })

  it('deny, closing the window and silence all mean no', async () => {
    const p1 = a.request(req())
    a.answer(firstId(), 'deny')
    expect(await p1).toBe('rejected')
    const p2 = a.request(req())
    a.denyAll()
    expect(await p2).toBe('rejected')
    const p3 = a.request(req())
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS)
    expect(await p3).toBe('expired')
  })

  it('temporary access covers that agent on that server until it runs out', async () => {
    const p = a.request(req())
    const same = a.request(req({ command: 'apt update' }))
    const other = a.request(req({ clientId: 'c2' }))
    a.answer(firstId(), 'grant-15m')
    expect(await p).toBe('approved')
    expect(await same).toBe('granted')
    expect(a.views()).toHaveLength(1) // the other agent still waits
    a.denyAll()
    expect(await other).toBe('rejected')

    expect(await a.request(req())).toBe('granted')
    void a.request(req({ servers: [web, db] })) // db is not covered
    expect(a.views()).toHaveLength(1)
    a.denyAll()

    vi.advanceTimersByTime(15 * 60_000 + 5)
    expect(a.grants()).toEqual([])
    void a.request(req())
    expect(a.views()).toHaveLength(1)
  })

  it('can be revoked, and ends when the agent is changed', async () => {
    void a.request(req({ servers: [web, db] }))
    a.answer(firstId(), 'grant-1h')
    expect(a.grants()).toHaveLength(2)
    a.revoke(a.grants()[0].id)
    expect(a.grants().map((g) => g.serverId)).toEqual(['s-db'])
    const open = a.request(req())
    a.forgetClient('c1')
    expect(await open).toBe('rejected')
    expect(a.grants()).toEqual([])
  })

  it('only accepts answers that were offered', async () => {
    void a.request(req())
    a.answer(firstId(), 'always') // no rule was offered
    a.answer(firstId(), 'nonsense' as never)
    a.answer('unknown', 'once')
    expect(a.views()).toHaveLength(1)
    a.denyAll()
    void a.request(req({ kind: 'access', command: '' }))
    a.answer(firstId(), 'once')
    expect(a.views()).toHaveLength(1)
    a.denyAll()
    const p = a.request(req({ rule: '/^x$/' }))
    a.answer(firstId(), 'always')
    expect(await p).toBe('approved')
    expect(hooks.onAlways).toHaveBeenCalledWith('/^x$/')
  })

  it('refuses a flood of questions', async () => {
    for (let i = 0; i < 20; i++) void a.request(req({ command: `x ${i}` }))
    expect(await a.request(req())).toBe('rejected')
  })
})
