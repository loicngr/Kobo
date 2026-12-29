import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { resolvePathInside } from './safe-path.js'

export class WorktreeFileError extends Error {
  constructor(public readonly code: 'not-found' | 'too-large' | 'empty') {
    super(code)
  }
}

const READ_CHUNK = 1024 * 1024
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const NON_BLOCK = constants.O_NONBLOCK ?? 0

/** Reads one worktree file for an agent; a path escaping the worktree ('..' or a symlink) is "not found". */
export async function readWorktreeFile(root: string | undefined, relativePath: string, limit: number): Promise<Buffer> {
  const notFound = () => new WorktreeFileError('not-found')
  if (!root) throw notFound()
  let fh: fs.FileHandle
  try {
    // The resolved leaf is opened with O_NOFOLLOW (a leaf swapped for a symlink fails), O_NONBLOCK keeps
    // a FIFO from blocking. A parent swapped for a symlink before the open is caught just below.
    fh = await fs.open(resolvePathInside(root, relativePath), constants.O_RDONLY | NO_FOLLOW | NON_BLOCK)
  } catch {
    throw notFound()
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    const stat = await fh.stat().catch(() => null)
    if (!stat?.isFile()) throw notFound()
    // Guarantee: the opened file is the very file (same device and inode) that the path resolves to,
    // inside the worktree, after the open. A hard link inside the worktree counts as a worktree file.
    const resolved = await Promise.resolve()
      .then(() => fs.stat(resolvePathInside(root, relativePath)))
      .catch(() => null)
    if (resolved?.dev !== stat.dev || resolved.ino !== stat.ino) throw notFound()
    if (stat.size > limit) throw new WorktreeFileError('too-large')
    // Never more than limit + 1 bytes, whatever the stat said: the file may grow meanwhile.
    for (;;) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, limit + 1 - size))
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null).catch(() => {
        throw notFound()
      })
      if (!bytesRead) break
      chunks.push(chunk.subarray(0, bytesRead))
      size += bytesRead
      if (size > limit) throw new WorktreeFileError('too-large')
    }
  } finally {
    await fh.close().catch(() => undefined)
  }
  if (!size) throw new WorktreeFileError('empty')
  return Buffer.concat(chunks, size)
}
