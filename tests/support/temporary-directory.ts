import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Hooks run in the order they were added, so a test that also stops a server has to remove its folder itself. */
export function temporaryDirectory(t: { after(fn: () => void): void }): string {
  const directory = mkdtempSync(join(tmpdir(), 'seadex-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}
