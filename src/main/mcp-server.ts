import http from 'http'
import type { IncomingMessage, ServerResponse } from 'http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { detectIssues } from '@shared/issues'
import type { Thresholds } from '@shared/issues'
import { MAX_RULES, evaluateCommand, exactRule, verdictReason } from '@shared/mcp'
import type { AuditEntry, McpClientView } from '@shared/mcp'
import { quoteWord } from '@shared/shell'
import type { LogRequest, LogResult, ServerInfo, ServerStatus } from '@shared/types'
import type { ApprovalOutcome, ApprovalRequest } from './approvals'
import type { ExecResult } from './monitor'
import type { McpStore } from './mcp-store'

export interface McpDeps {
  store: McpStore
  version: string
  listServers(): ServerInfo[]
  getStatus(id: string): ServerStatus | undefined
  thresholds(): Thresholds
  fetchLogs(req: LogRequest): Promise<LogResult>
  exec(serverId: string, command: string, timeoutMs: number, maxBytes: number): Promise<ExecResult>
  /** Asks the human, unless they already gave this agent temporary access. */
  approve(req: ApprovalRequest): Promise<ApprovalOutcome>
  /** Something the UI shows changed (agent seen, call counted). */
  changed(): void
}

const MAX_BODY = 1024 * 1024
const MAX_PARALLEL_EXEC = 4

const MAX_MULTI_SERVERS = 20

const INSTRUCTIONS = `Server Monitor gives you controlled access to the user's Linux servers over their existing SSH connections.
Start with list_servers. Prefer the dedicated tools over a shell: get_server_status and list_issues to look around, get_logs (with \`search\`) for Docker / PM2 / systemd logs, read_file for files, manage_service to start, stop or restart something. Use run_command for the rest and run_on_servers to run one command on several servers.
Everything is governed by a policy the user controls: a command may run at once, be refused, or wait for the user's approval, and every call is recorded in an audit log. Call get_policy to see the rules and check_command to test a command without running it.
Interrupt the user as little as possible: read-only commands and pipelines (docker ps | grep web) normally run without asking, while loops, $(...), variables, redirects to files and inline scripts always ask, so split work into simple commands. Give a short \`reason\` with anything that changes a server. If a task clearly needs several approvals, call request_access once instead. Never try to work around a refusal.`

const jsonRpcError = (message: string): string => JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null })

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const ok = (data: unknown): ToolResult => ({
  content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }]
})
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true })

/** Hints for MCP clients, so that they do not ask about calls that cannot change anything. */
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const
const MAY_CHANGE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const

/** The local MCP endpoint: `POST http://127.0.0.1:<port>/mcp` with `Authorization: Bearer <agent token>`. */
export class McpService {
  private server: http.Server | null = null
  private _port = 0
  private _error: string | undefined
  private inflight = new Map<string, number>()
  private changedTimer: NodeJS.Timeout | undefined

  constructor(private readonly deps: McpDeps) {}

  get listening(): boolean {
    return !!this.server?.listening
  }
  get port(): number {
    return this._port
  }
  get error(): string | undefined {
    return this._error
  }
  get url(): string {
    return `http://127.0.0.1:${this._port}/mcp`
  }

  async start(port: number): Promise<void> {
    await this.stop()
    this._error = undefined
    this._port = port
    const server = http.createServer((req, res) => void this.handle(req, res))
    server.on('clientError', (_e, socket) => socket.destroy())
    this.server = server
    await new Promise<void>((resolve) => {
      server.once('error', (e: NodeJS.ErrnoException) => {
        this._error = e.code === 'EADDRINUSE' ? `Port ${port} is already in use` : e.message
        this.server = null
        resolve()
      })
      // loopback only: the endpoint is never reachable from the network
      server.listen(port, '127.0.0.1', () => resolve())
    })
    // when port 0 was requested (tests), pick up the real one
    const addr = this.server?.address()
    if (addr && typeof addr === 'object') this._port = addr.port
  }

  async stop(): Promise<void> {
    const s = this.server
    this.server = null
    if (!s) return
    s.closeAllConnections?.()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  // ---------------------------------------------------------------- HTTP layer
  private notifyChanged(): void {
    if (this.changedTimer) return
    this.changedTimer = setTimeout(() => {
      this.changedTimer = undefined
      this.deps.changed()
    }, 800)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (code: number, message: string, headers: Record<string, string> = {}): void => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
      res.end(jsonRpcError(message))
    }
    try {
      // Only the exact loopback host names: blocks DNS-rebinding pages from reaching the endpoint.
      const host = String(req.headers.host ?? '').toLowerCase()
      if (![`127.0.0.1:${this._port}`, `localhost:${this._port}`, `[::1]:${this._port}`].includes(host)) return send(403, 'Forbidden host')
      // Browsers always send Origin on cross-site requests; native MCP clients never do.
      if (req.headers.origin) return send(403, 'Browser requests are not allowed')
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (path !== '/mcp') return send(404, 'Not found')
      if (req.method !== 'POST') return send(405, 'Method not allowed', { Allow: 'POST' })

      const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))
      const stored = m ? this.deps.store.authenticate(m[1]) : null
      if (!stored) return send(401, 'Missing or invalid agent token', { 'WWW-Authenticate': 'Bearer realm="server-monitor"' })
      if (!stored.enabled) return send(403, 'This agent is disabled')

      const raw = await readBody(req)
      if (raw === null) return send(413, 'Request too large')
      let body: unknown
      try {
        body = JSON.parse(raw)
      } catch {
        return send(400, 'Invalid JSON')
      }

      // remember what the agent calls itself (shown in the app)
      const info = findClientInfo(body)
      this.deps.store.touch(stored.id, { info })
      this.notifyChanged()

      const mcp = this.buildServer(stored.id)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        void transport.close()
        void mcp.close()
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      if (!res.headersSent) send(500, e instanceof Error ? e.message : 'Internal error')
      else res.end()
    }
  }

  // ---------------------------------------------------------------- tools
  private client(id: string): McpClientView | undefined {
    return this.deps.store.clients().find((c) => c.id === id)
  }

  private scope(c: McpClientView): ServerInfo[] {
    const all = this.deps.listServers()
    return c.servers === 'all' ? all : all.filter((s) => (c.servers as string[]).includes(s.id))
  }

  private resolve(c: McpClientView, ref: string): { server: ServerInfo } | { error: string } {
    const scope = this.scope(c)
    const r = ref.trim().toLowerCase()
    const hits = scope.filter((s) => s.id.toLowerCase() === r || s.name.toLowerCase() === r || s.host.toLowerCase() === r)
    if (hits.length === 1) return { server: hits[0] }
    const names = scope.map((s) => s.name).join(', ') || '(none)'
    return {
      error:
        hits.length > 1
          ? `"${ref}" matches several servers; use the id. Available: ${names}`
          : `Server "${ref}" not found or not permitted for this agent. Available: ${names}`
    }
  }

  private record(entry: Omit<AuditEntry, 'ts'>): void {
    this.deps.store.audit(entry)
    this.notifyChanged()
  }

  private buildServer(clientId: string): McpServer {
    const deps = this.deps
    const view = this.client(clientId)
    const mcp = new McpServer({ name: 'server-monitor', version: deps.version }, { instructions: INSTRUCTIONS })
    if (!view) return mcp
    const base = { clientId, clientName: view.name }
    const touchCall = (): void => deps.store.touch(clientId, { call: true })
    const serverArg = z.string().describe('Server id, name or host (see list_servers)')

    if (view.caps.read) {
      mcp.registerTool(
        'list_servers',
        {
          annotations: READ_ONLY,
          description:
            'List the servers this agent may use, with a live health summary (state, CPU, memory, disk, uptime, Docker/PM2/service counts).',
          inputSchema: {}
        },
        async () => {
          touchCall()
          const rows = this.scope(this.client(clientId) ?? view).map((s) => summary(s, deps.getStatus(s.id)))
          this.record({ ...base, tool: 'list_servers', decision: 'ok' })
          return ok(rows)
        }
      )

      mcp.registerTool(
        'get_server_status',
        {
          annotations: READ_ONLY,
          description:
            'Detailed live status of one server: resources, disks, Docker containers, PM2 processes, systemd services, listening ports and availability.',
          inputSchema: { server: serverArg }
        },
        async ({ server }) => {
          touchCall()
          const r = this.resolve(this.client(clientId) ?? view, server)
          if ('error' in r) return fail(r.error)
          this.record({ ...base, tool: 'get_server_status', serverId: r.server.id, serverName: r.server.name, decision: 'ok' })
          return ok(detail(r.server, deps.getStatus(r.server.id)))
        }
      )

      mcp.registerTool(
        'list_issues',
        {
          annotations: READ_ONLY,
          description:
            "Problems that currently need attention across this agent's servers (offline, high CPU/memory/disk, stopped containers, errored PM2 processes, failed services).",
          inputSchema: {}
        },
        async () => {
          touchCall()
          const th = deps.thresholds()
          const issues = this.scope(this.client(clientId) ?? view).flatMap((s) =>
            detectIssues(deps.getStatus(s.id), th).map((i) => ({
              server: s.name,
              kind: i.kind,
              severity: i.severity,
              value: i.value,
              names: i.names
            }))
          )
          this.record({ ...base, tool: 'list_issues', decision: 'ok' })
          return ok(issues.length ? issues : 'No open problems.')
        }
      )

      mcp.registerTool(
        'get_policy',
        {
          annotations: READ_ONLY,
          description:
            'Shows what this agent is allowed to do: capabilities, server scope and the command policy (mode, deny list, allow list, limits). Read this before using run_command.',
          inputSchema: {}
        },
        async () => {
          touchCall()
          const c = this.client(clientId) ?? view
          const p = deps.store.policy
          this.record({ ...base, tool: 'get_policy', decision: 'ok' })
          return ok({
            agent: c.name,
            capabilities: c.caps,
            servers: this.scope(c).map((s) => s.name),
            commands: {
              mode: p.mode,
              meaning: MODE_TEXT[p.mode],
              denyList: p.deny,
              allowList: p.mode === 'blacklist' ? undefined : p.allow,
              readOnlyCommandsRunWithoutAsking: p.mode === 'ask' ? p.autoAllowSafe && p.smartReadOnly : undefined,
              timeoutSeconds: p.timeoutSec,
              maxOutputKilobytes: p.maxOutputKb
            }
          })
        }
      )
    }

    if (view.caps.logs) {
      mcp.registerTool(
        'get_logs',
        {
          annotations: READ_ONLY,
          description:
            'Read the latest log lines of a Docker container, a PM2 process or a systemd service (journal) on a server. Names come from get_server_status.',
          inputSchema: {
            server: serverArg,
            kind: z.enum(['docker', 'pm2', 'service']).describe('docker = container, pm2 = PM2 process, service = systemd unit'),
            name: z.string().describe('Container / process / unit name'),
            lines: z.number().int().min(10).max(2000).optional().describe('How many trailing lines to look at (default 200)'),
            search: z
              .string()
              .max(200)
              .optional()
              .describe('Only return lines containing this text (case-insensitive); use a|b for alternatives')
          }
        },
        async ({ server, kind, name, lines, search }) => {
          touchCall()
          const r = this.resolve(this.client(clientId) ?? view, server)
          if ('error' in r) return fail(r.error)
          const res = await deps.fetchLogs({ serverId: r.server.id, kind, name, lines: lines ?? 200 })
          this.record({
            ...base,
            tool: 'get_logs',
            serverId: r.server.id,
            serverName: r.server.name,
            command: `${kind}: ${name}`,
            decision: res.ok ? 'ok' : 'error',
            reason: res.error
          })
          if (!res.ok) return fail(res.error ?? 'Could not read the logs')
          if (!search?.trim()) return ok(res.text || '(no output)')
          const hits = searchLines(res.text, search)
          return ok(hits.length ? hits.join('\n') : `No line contains "${search}" in the last ${lines ?? 200} lines.`)
        }
      )
    }

    if (view.caps.exec) this.registerExecTools(mcp, view)
    return mcp
  }

  // ---------------------------------------------------------------- tools that go through the command policy
  private registerExecTools(mcp: McpServer, view: McpClientView): void {
    const deps = this.deps
    const clientId = view.id
    const touchCall = (): void => deps.store.touch(clientId, { call: true })
    const serverArg = z.string().describe('Server id, name or host (see list_servers)')
    const commandArg = z.string().min(1).max(4000).describe('The command line to run')
    const reasonArg = z.string().max(300).optional().describe('One short sentence for the user: why this is needed')
    const timeoutArg = z.number().int().min(1).max(600).optional().describe("Optional shorter timeout; cannot exceed the user's limit")

    mcp.registerTool(
      'run_command',
      {
        annotations: MAY_CHANGE,
        description:
          "Run a shell command on a server over SSH and return stdout, stderr and the exit code. Subject to the user's command policy: it can be refused, or wait for the user to approve it. Prefer read-only diagnostics; each call is audited.",
        inputSchema: { server: serverArg, command: commandArg, reason: reasonArg, timeout_seconds: timeoutArg }
      },
      async ({ server, command, reason, timeout_seconds }) => {
        touchCall()
        const r = this.resolve(this.client(clientId) ?? view, server)
        if ('error' in r) return fail(r.error)
        const [res] = await this.execute(view, 'run_command', [r.server], command, reason, timeout_seconds)
        return res.result
      }
    )

    mcp.registerTool(
      'run_on_servers',
      {
        annotations: MAY_CHANGE,
        description:
          'Run the same shell command on several servers at once. Same policy as run_command, but the user is asked only once for all of them.',
        inputSchema: {
          servers: z.array(z.string()).min(1).max(MAX_MULTI_SERVERS).describe('Server ids, names or hosts'),
          command: commandArg,
          reason: reasonArg,
          timeout_seconds: timeoutArg
        }
      },
      async ({ servers, command, reason, timeout_seconds }) => {
        touchCall()
        const targets = new Map<string, ServerInfo>()
        for (const ref of servers) {
          const r = this.resolve(this.client(clientId) ?? view, ref)
          if ('error' in r) return fail(r.error)
          targets.set(r.server.id, r.server)
        }
        const results = await this.execute(view, 'run_on_servers', [...targets.values()], command, reason, timeout_seconds)
        const rows = results.map(({ server, payload, result }) => ({
          server: server.name,
          ...(payload ?? { error: result.content[0].text })
        }))
        return { ...ok(rows), isError: results.every((x) => x.result.isError) || undefined }
      }
    )

    mcp.registerTool(
      'read_file',
      {
        annotations: READ_ONLY,
        description:
          'Read part of a text file on a server. Ordinary files are returned at once; files that usually hold credentials need the user to approve.',
        inputSchema: {
          server: serverArg,
          path: z
            .string()
            .max(1000)
            .regex(/^\/[^\r\n\0]*$/, 'must be an absolute path')
            .describe('Absolute path'),
          lines: z.number().int().min(1).max(5000).optional().describe('How many lines (default 200)'),
          from_line: z.number().int().min(1).optional().describe('First line to return; without it the end of the file is returned'),
          reason: reasonArg
        }
      },
      async ({ server, path, lines = 200, from_line, reason }) => {
        touchCall()
        const r = this.resolve(this.client(clientId) ?? view, server)
        if ('error' in r) return fail(r.error)
        const file = quoteWord(path)
        const command = from_line ? `sed -n '${from_line},${from_line + lines - 1}p' ${file}` : `tail -n ${lines} ${file}`
        const [{ payload, result }] = await this.execute(view, 'read_file', [r.server], command, reason)
        if (!payload || result.isError) return result
        return payload.exitCode === 0
          ? ok(payload.stdout ? `${payload.stdout}${payload.truncated ? '\n(output truncated)' : ''}` : '(empty)')
          : fail(payload.stderr.trim() || `Exit code ${payload.exitCode}`)
      }
    )

    mcp.registerTool(
      'manage_service',
      {
        annotations: MAY_CHANGE,
        description:
          'Start, stop or restart a Docker container, a PM2 process or a systemd service. Follows the command policy, so the user usually has to approve it.',
        inputSchema: {
          server: serverArg,
          kind: z.enum(['docker', 'pm2', 'service']).describe('docker = container, pm2 = PM2 process, service = systemd unit'),
          name: z
            .string()
            .max(200)
            .regex(/^[A-Za-z0-9_][\w.@:-]*$/, 'is not a valid name')
            .describe('Container / process / unit name'),
          action: z.enum(['start', 'stop', 'restart']),
          reason: reasonArg
        }
      },
      async ({ server, kind, name, action, reason }) => {
        touchCall()
        const r = this.resolve(this.client(clientId) ?? view, server)
        if ('error' in r) return fail(r.error)
        const command = `${kind === 'service' ? 'systemctl' : kind} ${action} ${name}`
        const [res] = await this.execute(view, 'manage_service', [r.server], command, reason)
        return res.result
      }
    )

    mcp.registerTool(
      'check_command',
      {
        annotations: READ_ONLY,
        description:
          'Tells what would happen with a command under the current policy (runs at once / asks the user / refused) and why. Nothing is executed.',
        inputSchema: { command: commandArg }
      },
      async ({ command }) => {
        touchCall()
        const v = evaluateCommand(command, deps.store.policy)
        this.record({ clientId, clientName: view.name, tool: 'check_command', command, decision: 'ok' })
        return ok({ decision: { allow: 'runs at once', ask: 'asks the user', deny: 'refused' }[v.decision], reason: verdictReason(v) })
      }
    )

    mcp.registerTool(
      'request_access',
      {
        annotations: { ...MAY_CHANGE, destructiveHint: false },
        description:
          'Ask the user once for temporary access (15 minutes or 1 hour, their choice) to some servers, so that a longer task does not need an approval for every command. The deny list still applies.',
        inputSchema: {
          servers: z.array(z.string()).min(1).max(MAX_MULTI_SERVERS).describe('Only the servers the task needs'),
          reason: z.string().min(5).max(300).describe('What you are going to do, in one or two plain sentences')
        }
      },
      async ({ servers, reason }) => {
        touchCall()
        const c = this.client(clientId) ?? view
        if (!c.caps.exec) return fail('This agent is not allowed to run commands.')
        const mode = deps.store.policy.mode
        if (mode !== 'ask') return fail(`Temporary access does not apply to the current policy: ${MODE_TEXT[mode]}`)
        const targets = new Map<string, ServerInfo>()
        for (const ref of servers) {
          const r = this.resolve(c, ref)
          if ('error' in r) return fail(r.error)
          targets.set(r.server.id, r.server)
        }
        const list = [...targets.values()]
        const outcome = await deps.approve({ kind: 'access', clientId, clientName: c.name, servers: list.map(idName), command: '', reason })
        const yes = outcome === 'approved' || outcome === 'granted'
        for (const s of list)
          this.record({
            clientId,
            clientName: c.name,
            tool: 'request_access',
            serverId: s.id,
            serverName: s.name,
            decision: yes ? 'approved' : outcome,
            reason
          })
        return yes ? ok('Temporary access granted. The deny list still applies.') : fail(NOT_APPROVED[outcome])
      }
    )
  }

  /** The only way to the shell: checks the policy, asks the user when needed, runs the command and writes the audit log. */
  private async execute(
    view: McpClientView,
    tool: string,
    servers: ServerInfo[],
    command: string,
    reason?: string,
    timeoutSec?: number
  ): Promise<ExecOutcome[]> {
    const { deps } = this
    const clientId = view.id
    const c = this.client(clientId) ?? view
    const all = (message: string): ExecOutcome[] => servers.map((server) => ({ server, result: fail(message) }))
    const entry = (s: ServerInfo): Omit<AuditEntry, 'ts' | 'decision'> => ({
      clientId,
      clientName: c.name,
      tool,
      serverId: s.id,
      serverName: s.name,
      command
    })
    const recordAll = (decision: AuditEntry['decision'], why: string): void =>
      servers.forEach((s) => this.record({ ...entry(s), decision, reason: why }))
    if (!c.caps.exec) return all('This agent is not allowed to run commands.')

    const v = evaluateCommand(command, deps.store.policy)
    if (v.decision === 'deny') {
      recordAll('denied', verdictReason(v))
      return all(`Command refused: ${verdictReason(v)}`)
    }
    let decision: AuditEntry['decision'] = 'allowed'
    let note: string | undefined
    if (v.decision === 'ask') {
      const p = deps.store.policy
      const outcome = await deps.approve({
        kind: 'command',
        clientId,
        clientName: c.name,
        servers: servers.map(idName),
        command,
        reason,
        detail: v.detail,
        rule: p.autoAllowSafe && p.allow.length < MAX_RULES ? (exactRule(command) ?? undefined) : undefined
      })
      if (outcome === 'rejected' || outcome === 'expired') {
        recordAll(outcome, outcome === 'expired' ? 'No answer in time' : 'Not approved by the user')
        return all(NOT_APPROVED[outcome])
      }
      if (outcome === 'approved') decision = 'approved'
      else note = 'Temporary access'

      // the user may have cut the agent off or changed the rules while the question was open
      const later = this.client(clientId)
      const inScope = later ? this.scope(later).map((s) => s.id) : []
      if (!later?.enabled || !later.caps.exec || !servers.every((s) => inScope.includes(s.id)))
        return all('This agent no longer has access.')
      const again = evaluateCommand(command, deps.store.policy)
      if (again.decision === 'deny') {
        recordAll('denied', verdictReason(again))
        return all(`Command refused: ${verdictReason(again)}`)
      }
    }

    const running = this.inflight.get(clientId) ?? 0
    if (running >= MAX_PARALLEL_EXEC) return all(`Too many commands running at once (limit ${MAX_PARALLEL_EXEC}). Wait for one to finish.`)
    this.inflight.set(clientId, running + 1)
    try {
      const policy = deps.store.policy
      const timeout = Math.min(timeoutSec ?? policy.timeoutSec, policy.timeoutSec)
      return await Promise.all(
        servers.map(async (server): Promise<ExecOutcome> => {
          try {
            const out = await deps.exec(server.id, command, timeout * 1000, policy.maxOutputKb * 1024)
            this.record({
              ...entry(server),
              decision,
              exitCode: out.code,
              ms: out.ms,
              reason: out.timedOut ? 'Timed out' : out.truncated ? 'Output truncated' : note
            })
            const payload = {
              exitCode: out.code,
              timedOut: out.timedOut,
              truncated: out.truncated,
              durationMs: out.ms,
              stdout: out.stdout,
              stderr: out.stderr
            }
            return { server, payload, result: out.timedOut ? { ...ok(payload), isError: true } : ok(payload) }
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e)
            this.record({ ...entry(server), decision: 'error', reason: message })
            return { server, result: fail(message) }
          }
        })
      )
    } finally {
      this.inflight.set(clientId, Math.max(0, (this.inflight.get(clientId) ?? 1) - 1))
    }
  }
}

interface ExecOutcome {
  server: ServerInfo
  result: ToolResult
  /** Present when the command ran. */
  payload?: { exitCode: number | null; timedOut: boolean; truncated: boolean; durationMs: number; stdout: string; stderr: string }
}

const idName = (s: ServerInfo): { id: string; name: string } => ({ id: s.id, name: s.name })

const NOT_APPROVED = {
  rejected: 'The user did not approve this: they rejected it. Do not retry it unchanged; ask them what they prefer.',
  expired: 'The user did not approve this: nobody answered in time. They may be away; continue with read-only work or ask in the chat.'
} as const

/** Lines containing any of the `a|b` alternatives, case-insensitive. */
export function searchLines(text: string, search: string): string[] {
  const words = search
    .toLowerCase()
    .split('|')
    .map((w) => w.trim())
    .filter(Boolean)
  return text.split('\n').filter((l) => words.some((w) => l.toLowerCase().includes(w)))
}

const MODE_TEXT = {
  off: 'Command execution is disabled.',
  ask: "Commands need the user's approval, except those that match the allow list or are recognised as read-only (if enabled) and those covered by temporary access.",
  whitelist: 'Only commands that match the allow list may run; anything else is refused.',
  blacklist: 'Any command may run unless it matches the deny list.'
} as const

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const b = chunk as Buffer
    size += b.length
    if (size > MAX_BODY) return null
    chunks.push(b)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** `initialize` carries params.clientInfo = { name, version }. */
function findClientInfo(body: unknown): { name: string; version: string } | undefined {
  for (const msg of Array.isArray(body) ? body : [body]) {
    const m = msg as { method?: unknown; params?: { clientInfo?: { name?: unknown; version?: unknown } } } | null
    if (m?.method === 'initialize' && typeof m.params?.clientInfo?.name === 'string') {
      return { name: m.params.clientInfo.name, version: String(m.params.clientInfo.version ?? '') }
    }
  }
  return undefined
}

// ---------------------------------------------------------------- shaping data for agents
const pct = (n: number): number => Math.round(n * 10) / 10

function summary(s: ServerInfo, st: ServerStatus | undefined): Record<string, unknown> {
  const base = { id: s.id, name: s.name, host: s.host }
  if (!st || st.state !== 'online') return { ...base, state: st?.state ?? 'connecting', error: st?.error }
  const worst = st.disks.reduce<{ mount: string; pct: number } | null>(
    (a, d) => (!a || d.pct > a.pct ? { mount: d.mount, pct: d.pct } : a),
    null
  )
  return {
    ...base,
    state: st.state,
    os: st.os,
    uptimeSeconds: Math.round(st.uptimeSec),
    cpuPercent: pct(st.cpu),
    memoryPercent: pct(st.memPct),
    worstDisk: worst ? { mount: worst.mount, percent: pct(worst.pct) } : undefined,
    docker: st.docker.available ? { running: st.docker.running, total: st.docker.total } : undefined,
    pm2: st.pm2.available && st.pm2.daemon ? { online: st.pm2.online, total: st.pm2.total } : undefined,
    failedServices: st.services.failed
  }
}

function detail(s: ServerInfo, st: ServerStatus | undefined): Record<string, unknown> {
  if (!st || st.state !== 'online') return { id: s.id, name: s.name, host: s.host, state: st?.state ?? 'connecting', error: st?.error }
  return {
    id: s.id,
    name: s.name,
    host: s.host,
    state: st.state,
    os: st.os,
    kernel: st.kernel,
    hostname: st.hostname,
    uptimeSeconds: Math.round(st.uptimeSec),
    latencyMs: st.latencyMs,
    cpu: { percent: pct(st.cpu), cores: st.cores, load: st.load },
    memory: {
      percent: pct(st.memPct),
      usedBytes: st.memUsed,
      totalBytes: st.memTotal,
      swapUsedBytes: st.swapUsed,
      swapTotalBytes: st.swapTotal
    },
    network: { rxBytesPerSecond: Math.round(st.netRx), txBytesPerSecond: Math.round(st.netTx) },
    disks: st.disks.map((d) => ({ mount: d.mount, fs: d.fs, percent: pct(d.pct), usedBytes: d.used, sizeBytes: d.size })),
    docker: st.docker.available ? st.docker.containers : null,
    pm2:
      st.pm2.available && st.pm2.daemon
        ? st.pm2.procs.map((p) => ({ name: p.name, status: p.status, cpuPercent: p.cpu, memoryBytes: p.memory, restarts: p.restarts }))
        : null,
    services: st.services.available ? { running: st.services.running, failed: st.services.failed } : null,
    ports: st.ports,
    availability: st.availability
  }
}
