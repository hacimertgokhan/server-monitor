import { describe, expect, it } from 'vitest'
import { matchesTag, normalizeTags, tagOptions } from './tags'
import type { ServerInfo } from './types'

const legacy: ServerInfo = { id: '1', name: 'web', host: 'example.org', port: 22, username: 'deploy', authType: 'key' }
const tagged = { ...legacy, id: '2', tags: ['Prod', 'EU'] }

describe('server tags', () => {
  it('trims, ignores blank or invalid entries and keeps the first spelling', () => {
    expect(normalizeTags([' Prod ', null, 'prod', '   ', 'EU', 'eu'])).toEqual(['Prod', 'EU'])
    expect(normalizeTags(undefined)).toEqual([])
  })
  it('combines groups across the fleet without duplicate options', () => {
    expect(tagOptions([legacy, tagged, { ...legacy, tags: ['prod', 'Backup'] }])).toEqual(['Backup', 'EU', 'Prod'])
  })
  it('matches complete tags and supports legacy servers and cleared tags', () => {
    expect(matchesTag(tagged, 'prod')).toBe(true)
    expect(matchesTag(tagged, 'eu')).toBe(true)
    expect(matchesTag(tagged, 'pro')).toBe(false)
    expect(matchesTag(tagged, '')).toBe(false)
    expect(matchesTag(legacy, '')).toBe(true)
    expect(matchesTag({ ...tagged, tags: [] }, '')).toBe(true)
    expect(matchesTag(legacy, null)).toBe(true)
    expect(matchesTag(tagged, null)).toBe(true)
  })
})
