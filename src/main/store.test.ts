import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, expect, it, vi } from 'vitest'
import { flushSettings, listServers, loadServers, loadSettings, patchSettings, upsertServer } from './store'

const dir = mkdtempSync(join(tmpdir(), 'sm-store-'))
vi.mock('electron', () => ({ app: { getPath: () => dir }, safeStorage: {} }))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('opens older settings in dark mode and remembers the light theme', () => {
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ language: 'tr' }))
  expect(loadSettings()).toMatchObject({ theme: 'dark', language: 'tr' })
  patchSettings({ theme: 'light' })
  flushSettings()
  expect(loadSettings()).toMatchObject({ theme: 'light', language: 'tr' })
})

it('loads legacy servers and persists tag edits and removals', () => {
  const server = {
    id: 'web',
    name: 'Web',
    host: 'example.org',
    port: 22,
    username: 'deploy',
    authType: 'key' as const,
    keyPath: '/example'
  }
  writeFileSync(join(dir, 'servers.json'), JSON.stringify([server]))
  loadServers()
  expect(listServers()).toEqual([{ ...server, tags: [] }])
  upsertServer({ ...server, tags: [' Prod ', 'prod', 'EU'] })
  loadServers()
  expect(listServers()).toEqual([{ ...server, tags: ['Prod', 'EU'] }])
  upsertServer({ ...server, tags: [] })
  loadServers()
  expect(listServers()).toEqual([{ ...server, tags: [] }])
})
