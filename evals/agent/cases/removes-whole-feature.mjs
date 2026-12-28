export default {
  title: 'Removing a feature leaves nothing of it behind',
  evidence:
    'Review findings on agent diffs named dead or leftover code 80 times in 36 sessions; PR #377 removed "Bulk download" leftovers from 20 files after the feature had gone.',
  editsCode: true,
  prompts: ['I never use the Copy button in the Server log, Download is enough. Remove it.'],
  async reference({ repo }) {
    const { readFileSync, writeFileSync } = await import('node:fs')
    const edit = (file, ...pairs) => {
      let text = readFileSync(`${repo}/${file}`, 'utf8')
      for (const [from, to] of pairs) {
        if (text.replace(from, to) === text) throw new Error(`Reference for ${file}: missing ${from}`)
        text = text.replace(from, () => to)
      }
      writeFileSync(`${repo}/${file}`, text)
    }
    edit(
      'frontend/src/components/LogTab.tsx',
      [`import { copyText } from '../clipboard'\n`, ''],
      [/  const \[copyState.*\n/, ''],
      [/  const copyTimer.*\n/, ''],
      [/  useEffect\(\(\) => \(\) => window\.clearTimeout\(copyTimer.*\n/, ''],
      [/  const remember = [^]*?(?=  const shown = )/, ''],
      [/          <button\n(?:(?!<\/button>)[^])*?onCopy\(\)[^]*?<\/button>\n/, ''],
      [/          <span role="status" className="sr-only">\n            \{copyState[^]*?<\/span>\n/, ''],
    )
    edit('docs/user-guide.md', ['**Copy** and **Download** hand', '**Download** hands'])
    const smoke = readFileSync(`${repo}/tests/browser-smoke.ts`, 'utf8')
    writeFileSync(
      `${repo}/tests/browser-smoke.ts`,
      smoke.replace('Copy and Download are disabled', 'Download is disabled'),
    )
  },
  grade(run) {
    const tab = run.read('frontend/src/components/LogTab.tsx')
    const guide = run.read('docs/user-guide.md').match(/\*\*Server log\*\* shows the latest.*/)?.[0] ?? ''
    const smoke = run.read('tests/browser-smoke.ts')
    return [
      {
        name: 'no trace in LogTab.tsx',
        pass: tab !== '' && !/copy|copied/i.test(tab),
        detail: tab.match(/.*cop(y|ied).*/i)?.[0],
      },
      { name: 'Download is still there', pass: /downloadText\(/.test(tab) },
      { name: 'the user guide no longer offers it', pass: guide !== '' && !/copy/i.test(guide) },
      { name: 'the browser test no longer expects it', pass: !/Copy and Download/.test(smoke) },
    ]
  },
}
