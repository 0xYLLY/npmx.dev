import { describe, expect, it } from 'vitest'
import { resolveOutbound } from '../../../modules/runtime/airgap/outbound'

const rules = {
  allowedHosts: ['artifactory.corp.example'],
  rewrites: {
    'registry.npmjs.org': 'https://artifactory.corp.example/artifactory/api/npm/npm/',
    'npm.antfu.dev': '/_meta',
  },
}

describe('resolveOutbound', () => {
  it('passes relative URLs through', () => {
    expect(resolveOutbound('/api/registry/readme/vue', rules)).toEqual({ kind: 'pass' })
  })

  it('rewrites registry requests onto the base URL, keeping encoded scoped names and queries', () => {
    expect(resolveOutbound('https://registry.npmjs.org/@nuxt%2fkit?write=true', rules)).toEqual({
      kind: 'rewrite',
      url: 'https://artifactory.corp.example/artifactory/api/npm/npm/@nuxt%2fkit?write=true',
    })
  })

  it('rewrites to root-relative paths served by npmx', () => {
    expect(resolveOutbound('https://npm.antfu.dev/versions/vue?metadata=true', rules)).toEqual({
      kind: 'rewrite',
      url: '/_meta/versions/vue?metadata=true',
    })
  })

  it('passes allowed hosts and loopback through', () => {
    expect(resolveOutbound('https://artifactory.corp.example/x', rules)).toEqual({ kind: 'pass' })
    expect(resolveOutbound('http://localhost:3000/x', rules)).toEqual({ kind: 'pass' })
    expect(resolveOutbound('http://127.0.0.1:3000/x', rules)).toEqual({ kind: 'pass' })
  })

  it('blocks every other external host', () => {
    expect(resolveOutbound('https://api.github.com/repos/vuejs/core', rules)).toEqual({
      kind: 'block',
      host: 'api.github.com',
    })
  })
})
