// Things kept on this device as JSON. Storage can be full, blocked (private mode) or hold something broken;
// the app then works without the saved copy.

export function readSaved(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/** Save `value`, or remove what's saved when it's null. */
export function save(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Can't be kept on this device; it still applies until the app closes.
  }
}
