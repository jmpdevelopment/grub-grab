// Runtime config is served as /config.json by the CDK deployment.
// If it's missing, the app runs in local mode (data stays on this device).
import { hasSession } from './auth'
import { giveUpAfter, NoConnectionError, send } from './connection'
import { readSaved, save } from './saved'

export interface AppConfig {
  apiUrl: string
  cognitoDomain: string // e.g. https://grubgrab-abc123.auth.eu-west-2.amazoncognito.com
  clientId: string
  /** "Fill from link" (AI recipe import) is switched on for this deployment. */
  aiImport?: boolean
}

const KEY = 'gg.config'
export const CONFIG_TIMEOUT_MS = 3000 // short: the app shows nothing until this is settled

let cached: AppConfig | null | undefined

const isConfig = (data: unknown): data is AppConfig => Boolean((data as AppConfig | null)?.apiUrl)

/** The config, 'none' if this deployment has none, or 'unknown' if we couldn't find out. */
async function fetchConfig(): Promise<AppConfig | 'none' | 'unknown'> {
  try {
    return await giveUpAfter(CONFIG_TIMEOUT_MS, async (signal) => {
      const res = await send('/config.json', { cache: 'no-store', signal })
      if (res.status === 404) return 'none'
      const data = res.ok ? await res.json() : null
      return isConfig(data) ? data : 'unknown'
    })
  } catch {
    return 'unknown'
  }
}

/**
 * The deployed config, or null for local mode. Without a connection it's the one from last time: falling back
 * to local mode would show an empty app and put anything added where the household never sees it. Throws if
 * someone is signed in here but there's no config from last time either.
 */
export async function loadConfig(): Promise<AppConfig | null> {
  if (cached !== undefined) return cached
  const found = await fetchConfig()
  if (typeof found === 'object') {
    save(KEY, found)
    return (cached = found)
  }
  const last = readSaved(KEY)
  if (found === 'unknown') {
    if (isConfig(last)) return (cached = last)
    if (hasSession()) throw new NoConnectionError()
  }
  return (cached = null)
}
