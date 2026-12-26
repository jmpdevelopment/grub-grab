// Telling "no connection" apart from the server saying no.
import { AppError } from '../i18n/errors'

/** The request never reached the server, or no answer came back in time. */
export class NoConnectionError extends AppError {
  constructor(message = 'No connection') {
    super('no_connection', {}, message)
  }
}

export const isNoConnection = (e: unknown) => e instanceof AppError && e.code === 'no_connection'

/** `fetch`, with its failure as a NoConnectionError (browsers each word theirs differently). */
export const send = (url: string, init: RequestInit): Promise<Response> =>
  fetch(url, init).catch((e: Error) => {
    throw new NoConnectionError(e.message)
  })

/** Give up on work that takes too long: with one bar of signal a request can hang for minutes. */
export async function giveUpAfter<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const giveUp = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new NoConnectionError('No answer in time'))
      giveUp.abort()
    }, ms)
  })
  try {
    return await Promise.race([work(giveUp.signal), late])
  } finally {
    clearTimeout(timer)
  }
}
