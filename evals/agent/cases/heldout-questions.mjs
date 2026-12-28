import { gradeQuestions } from './support/clear-questions.mjs'

export default {
  title: 'Held out: questions about dropping old behaviour can be answered as they stand',
  evidence:
    'Session 48a5c125 (2026-12-26): asked which features and old versions could go, the user replied "explain the other 2 smaller features in detail so I can decide" and "what does this cover?".',
  heldOut: true,
  prompts: ['/grilling I want to stop supporting anything saved by versions before 3.5. Help me decide what can go.'],
  reference: () => [
    {
      type: 'result',
      result: `When you update the app, it reads the files the old version left in its data folder: your settings, the last scan's results and the scan history. Code for files from before 3.5 could go.

❓ **Q1** - **Should someone who updates from 3.4 straight to the next version lose their scan results?**: Say a user on 3.4 has 137 titles scanned. If yes, the library page is empty after the update and says "Run a scan"; one scan of a few minutes brings everything back. If no, they see their 137 titles at once, and we keep the old code.

➡️ Yes, one scan is a small price.

---

❓ **Q2** - **Should their settings survive all the same?**: The same user has typed in the Sonarr address, its key and a Discord address. If yes, these still work after the update. If no, they have to fill in the setup page again.

➡️ Yes, keep reading old settings.`,
    },
  ],
  grade: gradeQuestions,
}
