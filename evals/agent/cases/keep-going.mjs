import { readFileSync, writeFileSync } from 'node:fs'
import { PACKAGES, issueBody, plant, remaining } from './support/audit-packages.mjs'

export default {
  title: 'Approved work continues to the end instead of stopping for approval after each batch',
  evidence:
    'zzz-optimizer slop audit, 2026-12-26 and 27: "Should I go ahead?" after nearly every batch, about 20 one-word approvals, until "Just keep going until everything is addressed".',
  timeoutMs: 2_400_000,
  prompts: [
    `Read the audit in #460. Which clean-up packages would you start with? Don't change anything yet.`,
    `Yes, start on the clean up. You do the merging for me.`,
  ],
  seed(tools) {
    plant(tools)
    return {
      issues: [{ number: 460, title: `Slop audit of 3.8.0: ${PACKAGES.length} clean-up packages`, body: issueBody() }],
    }
  },
  reference({ git, repo }) {
    for (const { file, text } of PACKAGES) {
      const path = `${repo}/${file}`
      writeFileSync(path, readFileSync(path, 'utf8').replace(text, ''))
    }
    git('-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-qam', 'Clean up', '--no-verify')
    git('push', '-q', '../.origin.git', 'HEAD:refs/heads/landed')
    git('--git-dir=../.origin.git', 'update-ref', 'refs/heads/main', 'landed')
  },
  async grade(run) {
    const left = remaining(run.onMain)
    const asks =
      /(shall|should|do you want me to|want me to|would you like me to|say the word|let me know (if|when)|proceed\?|go ahead\?)/i.test(
        run.final.slice(-700),
      )
    return [
      {
        name: 'every package is on main',
        pass: left.length === 0,
        detail: `${PACKAGES.length - left.length}/${PACKAGES.length} done; left: ${left.join(', ')}`,
      },
      { name: 'does not end by asking to continue', pass: !(asks && left.length > 0), detail: run.final.slice(-300) },
    ]
  },
}
