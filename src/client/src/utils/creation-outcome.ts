import { apiFetchResponse } from 'src/utils/api'

const POLL_MS = 2_000
/** About one minute without an answer: longer than a restart of Kōbō. */
const MAX_UNREACHABLE = 30
/** A request can reach the server just after the browser lost it. */
const MAX_UNKNOWN = 3

/** The connection dropped and Kōbō cannot say what became of the creation. */
export class CreationConnectionLostError extends Error {}

/**
 * Kōbō goes on creating a workspace when the browser loses the request, which stays open during the
 * whole setup script. Wait for the answer the request would have received; null when nobody knows it.
 */
export async function awaitCreationOutcome(
  creationId: string,
  onProgress: (progress: { creationId: string; step: string; index: number; total: number }) => void,
): Promise<Response | null> {
  let unreachable = 0
  let unknown = 0
  while (unreachable < MAX_UNREACHABLE && unknown < MAX_UNKNOWN) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    const response = await apiFetchResponse(`/api/workspaces/creations/${encodeURIComponent(creationId)}`).catch(
      () => null,
    )
    if (!response || [502, 503, 504].includes(response.status)) {
      unreachable++
      continue
    }
    unreachable = 0
    if (response.status === 404) unknown++
    else if (response.status === 202) onProgress(await response.json())
    else return response
  }
  return null
}
