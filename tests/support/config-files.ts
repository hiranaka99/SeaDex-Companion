import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { CONFIG_FILE, SECRETS_KEY_FILE } from '../../server/paths.js'

/** Puts the files back after the test. Hooks run in the order they were added, so add a reset that reads them after this. */
export function keepFiles(t: TestContext, files: string[]): void {
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  t.after(() =>
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    }),
  )
}

export const keepConfigFiles = (t: TestContext): void => keepFiles(t, [CONFIG_FILE, SECRETS_KEY_FILE])
