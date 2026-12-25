import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

// FLEETBOARD_HOME lets a second instance (demos, tests) keep its own state.
export const ROOT = process.env.FLEETBOARD_HOME || path.join(os.homedir(), '.fleetboard')
export const dirs = {
  root: ROOT,
  projects: path.join(ROOT, 'projects'),
  history: path.join(ROOT, 'history'),
  profiles: path.join(ROOT, 'profiles'),
  hooks: path.join(ROOT, 'hooks'),
  exports: path.join(ROOT, 'exports'),
  assets: path.join(ROOT, 'assets'),
  /** always empty: git calls that must not run a repository's hooks point core.hooksPath here */
  noHooks: path.join(ROOT, 'no-hooks')
}
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true })

/** Make a rename durable: the directory entry itself has to reach the disk. */
function syncDir(dir: string) {
  let fd: number | undefined
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch {
    /* Windows cannot fsync a directory and some filesystems refuse it: the rename still happened */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* already closed */
      }
    }
  }
}

/**
 * Write a file so that a crash or a power loss can only ever leave the old contents or the new ones.
 * `mode` 0o600 for files only the user may read. `tmp` for callers that need the temporary file to
 * sit somewhere particular — it must share a directory with `file`, or the rename is not atomic.
 *
 * Rename is atomic for the *name*, which is what stops a half-written file ever being seen under the
 * real one — but on its own it says nothing about when the new contents reach the disk. Without the
 * fsync, a power loss seconds after a save could leave the file present and empty, or holding a torn
 * tail (on ext4 with data=ordered, the classic zero-length file after a crash). For the board file
 * the recovery path in store.ts would then set it aside and fall back to a snapshot, so the user
 * loses up to five minutes of work for a write that had already "succeeded" — and a file in the
 * user's own project has no snapshot to fall back to at all.
 *
 * Returns the stat of the file it wrote, taken before the rename, so it cannot be that of a file
 * someone else puts there afterwards. Undefined when it could not be had: the write still stands.
 */
export function writeDurable(file: string, text: string | Uint8Array, mode?: number, tmp = `${file}.${process.pid}.tmp`): fs.Stats | undefined {
  let written: fs.Stats | undefined
  try {
    const fd = fs.openSync(tmp, 'w', mode ?? 0o666)
    try {
      fs.writeFileSync(fd, text)
      fs.fsyncSync(fd)
      try {
        written = fs.fstatSync(fd)
      } catch {
        /* the contents are on disk, which is what was asked for */
      }
    } finally {
      fs.closeSync(fd)
    }
    if (mode !== undefined) fs.chmodSync(tmp, mode)
    renameRetrying(tmp, file)
    syncDir(path.dirname(file))
    return written
  } catch (e) {
    // a failed write must not leave its temporary file behind: a full disk would otherwise litter one
    // per save, in the folder that is already out of room
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* nothing more to be done about it */
    }
    throw e
  }
}

/** writeDurable for state we keep as JSON. `pretty: false` for files nobody reads by hand. */
export function writeJsonAtomic(file: string, value: unknown, mode?: number, opts: { pretty?: boolean } = {}): fs.Stats | undefined {
  return writeDurable(file, opts.pretty === false ? JSON.stringify(value) : JSON.stringify(value, null, 2), mode)
}

/**
 * Windows refuses a rename for a moment while something holds the target open (antivirus, the search
 * indexer, a backup tool): try a few times before giving up.
 */
export function renameRetrying(from: string, to: string) {
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(from, to)
    } catch (e: any) {
      if (process.platform !== 'win32' || i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e
      const until = Date.now() + 15 * (i + 1)
      while (Date.now() < until) {
        /* a short synchronous wait: these writes are synchronous by design */
      }
    }
  }
}

/**
 * A regular file's contents, refusing anything else before reading. readFileSync on a FIFO waits for
 * a writer that may never come, and on a device (a symlink to /dev/zero) reads until memory runs out;
 * in the main process, which also carries every console's output, either one freezes the whole app.
 * A repo is untrusted content, so anything read from inside one comes through here.
 */
export function readRegularFile(file: string, max: number): Buffer {
  const st = fs.statSync(file)
  if (!st.isFile()) throw new Error(`Not a regular file: ${file}`)
  if (st.size > max) throw new Error(`Too large to read here (${Math.ceil(st.size / 1048576)} MB): ${file}`)
  return fs.readFileSync(file)
}

export const readRegularText = (file: string, max: number) => readRegularFile(file, max).toString('utf8')

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return fallback
  }
}
