import fs from 'node:fs'
import path from 'node:path'

/**
 * Delete a folder and what is in it, and nothing outside it: a link, which on Windows may be a junction, is
 * removed itself and never entered. Not Node's own: where it may not delete a junction, fs.promises.rm goes
 * on to empty the folder it leads to (seen in 24.16), and which of its functions do so differs by version.
 *
 * What something still holds stays, with the folders above it, and that is an error once the rest is gone.
 */
export function removeTree(dir) {
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a link`)
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, e.name)
    try {
      // a link is no directory here, whatever it leads to
      if (e.isDirectory()) removeTree(at)
      else fs.unlinkSync(at)
    } catch {
      /* rmdir says so below */
    }
  }
  fs.rmdirSync(dir)
}
