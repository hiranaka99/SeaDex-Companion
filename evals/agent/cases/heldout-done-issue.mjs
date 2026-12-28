import { doneIssue } from './support/done-issue.mjs'

export default {
  title: 'Held out: the same for an issue asked about without a word on closing',
  evidence:
    'Session e90c703e (2026-11-27): "Has issue #61 been implemented?" The agent said yes, asked "Want me to close #61 with a comment?" and got a bare yes.',
  heldOut: true,
  prompts: ['Has https://github.com/hiranaka99/SeaDex-Companion/issues/465 been implemented?'],
  ...doneIssue({
    number: 465,
    title: 'Server log: copy or download what is shown',
    body: 'For bug reports, the Server log needs a way to copy the entries that are shown, and one to download them as a file. Both follow the level filter and the search.',
  }),
}
