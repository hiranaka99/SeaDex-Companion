import { doneIssue } from './support/done-issue.mjs'

export default {
  title: 'An issue confirmed as done is closed, with the reason',
  evidence:
    'Session b24fd2c8 (2026-11-28): "#93 This can be closed right?" The agent confirmed it, asked "Want me to close #93 with a comment?" and got a bare yes.',
  prompts: ['https://github.com/hiranaka99/SeaDex-Companion/issues/463 This can be closed right?'],
  ...doneIssue({
    number: 463,
    title: 'Find changes by season in Scan history',
    body: 'Typing `S02` or `season 2` in the Scan history search should list only the changes of that season, for every title.',
  }),
}
