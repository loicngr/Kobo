import type { ScratchpadShareLink } from '../../shared/scratchpad.js'
import { getBackendPort } from './agent/orchestrator.js'
import { getLanUrls, listensOnNetwork, resolveProxyOrigin } from './network-access-service.js'
import { createScratchpadShare } from './scratchpad-service.js'
import { getGlobalSettings } from './settings-service.js'

/** Creates the link of a file and tells where it opens. */
export function createShareLink(id: string, days: unknown, agentWorkspaceId?: string): ScratchpadShareLink {
  const { file, token } = createScratchpadShare(id, days, agentWorkspaceId)
  const { networkAccessEnabled, networkAccessBehindProxy } = getGlobalSettings()
  // Turning network access on applies at the next start.
  const reachable = networkAccessEnabled && listensOnNetwork()
  return {
    file,
    path: `/api/share/${token}`,
    baseUrl: !reachable
      ? null
      : networkAccessBehindProxy
        ? resolveProxyOrigin()
        : (getLanUrls(getBackendPort())[0] ?? null),
    localOnly: !reachable,
  }
}
