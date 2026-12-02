import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The scripts under scripts/ run the compiled code in dist/ and are not typechecked, so a name they import that a
// module no longer exports would only fail when the script runs. Each named import of a dist/ module must exist.

const scriptsDir = new URL('../../scripts/', import.meta.url)

/** Every .mjs file under scripts/, by its URL. */
function scripts(dir: URL): URL[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? scripts(new URL(`${entry.name}/`, dir))
      : entry.name.endsWith('.mjs')
        ? [new URL(entry.name, dir)]
        : [],
  )
}

/** The named imports of dist/ modules a script makes, statically or with a destructured `await import`. */
function distImports(source: string): { specifier: string; names: string[] }[] {
  const shapes = [
    /\bimport\s*\{([^}]*)\}\s*from\s*'([^']*\/dist\/[^']+)'/g,
    /\b(?:const|let)\s*\{([^}]*)\}\s*=\s*await\s+import\(\s*'([^']*\/dist\/[^']+)'\s*\)/g,
  ]
  return shapes.flatMap(shape =>
    [...source.matchAll(shape)].map(([, names, specifier]) => ({
      specifier,
      names: names
        .split(',')
        .map(name => name.trim().split(/\s+as\s+|\s*:\s*/)[0])
        .filter(name => name && !name.startsWith('type ')),
    })),
  )
}

test('every name a script imports from dist/ is exported there', async () => {
  const checked: string[] = []
  for (const script of scripts(scriptsDir)) {
    const source = readFileSync(script, 'utf8')
    const imports = distImports(source)
    // Any other way of importing a dist/ module would go unchecked: name it here first.
    const references = source.match(/(?:\bfrom\s*|\bimport\(\s*)'[^']*\/dist\/[^']+'/g) || []
    assert.equal(
      imports.length,
      references.length,
      `${fileURLToPath(script)}: an import of dist/ this test cannot read`,
    )
    for (const { specifier, names } of imports) {
      const module = (await import(new URL(specifier, script).href)) as Record<string, unknown>
      for (const name of names) {
        assert.ok(
          name in module,
          `${fileURLToPath(script)} imports ${name} from ${specifier}, which does not export it`,
        )
        checked.push(name)
      }
    }
  }
  assert.ok(checked.length > 0, 'The scripts import nothing from dist/')
})
