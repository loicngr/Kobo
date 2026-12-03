import type { ChildProcess } from 'node:child_process'

/** Only the OS spawn boundary can prove that a busy executable never ran. */
export function observeNativeSpawn<T extends ChildProcess>(
  spawn: () => T,
  observe?: (state: 'busy' | 'started') => void,
): T {
  if (!observe) return spawn()
  const reportFailure = (error: unknown) => {
    const failure = error as NodeJS.ErrnoException | null
    if (failure?.code === 'ETXTBSY' && /^spawn(?: |$)/.test(failure.syscall ?? '')) observe('busy')
  }
  try {
    const child = spawn()
    if (child.pid !== undefined) observe('started')
    else {
      child.once('spawn', () => observe('started'))
      child.once('error', reportFailure)
    }
    return child
  } catch (error) {
    reportFailure(error)
    throw error
  }
}
