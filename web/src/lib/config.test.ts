import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CFG, fakeFetch, json, saveTokens } from '../test/fakes'

// config.ts caches its result, so import a fresh copy per test.
async function fresh() {
  vi.resetModules()
  return (await import('./config')).loadConfig
}

describe('loadConfig', () => {
  beforeEach(() => vi.resetModules())

  it('returns the deployed config and caches it', async () => {
    const { fn } = fakeFetch({ 'GET /config.json': () => json(CFG) })
    const loadConfig = await fresh()
    expect(await loadConfig()).toEqual(CFG)
    expect(await loadConfig()).toEqual(CFG)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn.mock.calls[0][1]).toMatchObject({ cache: 'no-store' })
  })

  it.each([
    ['missing file', () => new Response('not found', { status: 404 })],
    ['config without apiUrl', () => json({ clientId: 'x' })],
    ['null body', () => json(null)],
    ['not JSON (e.g. SPA fallback HTML)', () => new Response('<html>', { status: 200 })],
  ])('local mode on %s', async (_label, handler) => {
    fakeFetch({ 'GET /config.json': handler })
    expect(await (await fresh())()).toBeNull()
  })

  it('local mode when offline', async () => {
    fakeFetch({ 'GET /config.json': () => Promise.reject(new TypeError('Failed to fetch')) })
    expect(await (await fresh())()).toBeNull()
  })

  it('uses the config from last time when offline or when the server has a problem, not local mode', async () => {
    let answer = () => Promise.resolve(json(CFG))
    fakeFetch({ 'GET /config.json': () => answer() })
    await (await fresh())()
    answer = () => Promise.reject(new TypeError('Failed to fetch'))
    expect(await (await fresh())()).toEqual(CFG)
    answer = () => Promise.resolve(json({}, 503))
    expect(await (await fresh())()).toEqual(CFG)
    answer = () => Promise.resolve(new Response('', { status: 404 })) // the deployment really has none
    expect(await (await fresh())()).toBeNull()
  })

  it('without one, someone signed in is told to connect, and can try again', async () => {
    saveTokens()
    let online = false
    fakeFetch({ 'GET /config.json': () => (online ? json(CFG) : Promise.reject(new TypeError('Failed to fetch'))) })
    const loadConfig = await fresh()
    await expect(loadConfig()).rejects.toMatchObject({ code: 'no_connection' })
    online = true
    expect(await loadConfig()).toEqual(CFG)
  })
})
