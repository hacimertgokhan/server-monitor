import type { ServerInfo } from './types'

export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return []
  const unique = new Map<string, string>()
  for (const value of tags) {
    if (typeof value !== 'string') continue
    const tag = value.trim().normalize()
    const key = tag.toLowerCase()
    if (tag && !unique.has(key)) unique.set(key, tag)
  }
  return [...unique.values()]
}

export function tagOptions(servers: ServerInfo[]) {
  return normalizeTags(servers.flatMap((s) => s.tags ?? [])).sort((a, b) => a.localeCompare(b))
}

// null selects all servers, an empty string selects only untagged servers.
export function matchesTag(server: ServerInfo, key: string | null): boolean {
  if (key === null) return true
  if (!key) return !server.tags?.length
  return server.tags?.some((tag) => tag.toLowerCase() === key) ?? false
}
