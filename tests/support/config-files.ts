import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { CONFIG_FILE, SECRETS_KEY_FILE } from '../../server/paths.js'

export function keepConfigFiles(t: TestContext): void {
  const files = [CONFIG_FILE, SECRETS_KEY_FILE]
  const saved = files.map(file => (existsSync(file) ? readFileSync(file) : null))
  t.after(() =>
    files.forEach((file, index) => {
      const data = saved[index]
      if (data) writeFileSync(file, data)
      else rmSync(file, { force: true })
    }),
  )
}
