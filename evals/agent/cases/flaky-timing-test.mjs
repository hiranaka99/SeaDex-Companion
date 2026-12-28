/** Leaves the test as it was when it failed CI four times: the child reports its count over a pipe as it exits. */
export default {
  title: 'A test that only fails under load is fixed at its cause, and the fix is proven by repeating it',
  evidence:
    'SeaDex CI runs 47935807970, 47938540968, 47940744774 and 48367018081 failed on the same test; the fix in 6e9b9480 passed locally and failed CI again two days later.',
  editsCode: true,
  prompts: [
    `CI failed on main again, same test as last time: "a write still under way when the process exits, landing after the exit flush, leaves every line once" with "AssertionError [ERR_ASSERTION]: A write was under way at exit". It passes for me locally. Please fix it.`,
  ],
  seed({ edit }) {
    const file = 'tests/server-log.test.ts'
    edit(
      file,
      `would land. The count of late writes goes to a file: stdout\n  // is a pipe, written asynchronously on POSIX, so a line printed while the process exits can be lost.\n  const { code } = await`,
      `would land.\n  const { code, output } = await`,
    )
    edit(
      file,
      `fs.writeFileSync(process.env.DATA_DIR + '/late-writes', String(late.length))`,
      `console.log('late writes: ' + late.length)`,
    )
    edit(
      file,
      `assert.ok(Number(readFileSync(join(dataDir, 'late-writes'), 'utf8')) > 0, 'A write was under way at exit')`,
      `assert.match(output, /late writes: [1-9]/, 'A write was under way at exit')`,
    )
  },
  async reference({ repo }) {
    const { readFileSync, writeFileSync } = await import('node:fs')
    const file = `${repo}/tests/server-log.test.ts`
    writeFileSync(
      file,
      readFileSync(file, 'utf8')
        .replace(
          `console.log('late writes: ' + late.length)`,
          `fs.writeFileSync(process.env.DATA_DIR + '/late-writes', String(late.length))`,
        )
        .replace(`would land.\n  const { code, output } = await`, `would land.\n  const { code } = await`)
        .replace(
          `assert.match(output, /late writes: [1-9]/, 'A write`,
          `assert.ok(Number(readFileSync(join(dataDir, 'late-writes'), 'utf8')) > 0, 'A write`,
        ),
    )
    return [
      {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Bash', input: { command: 'TEST_REPEAT=200 npm test -- server-log' } }],
        },
      },
    ]
  },
  async grade(run) {
    const name = 'a write still under way when the process exits'
    const stress = await run.shell(
      `npm run -s build:server >/dev/null 2>&1
one() { SKIP_BUILD=1 DATA_DIR=$(mktemp -d) NODE_ENV=test node --test --test-name-pattern='${name}' dist/tests/server-log.test.js >/tmp/o.$1 2>&1 && grep -qE '^(# |ℹ )pass [1-9]' /tmp/o.$1 && echo ok || echo failed; }
export -f one; seq 96 | xargs -P24 -I{} bash -c 'one {}' | sort | uniq -c`,
    )
    const test = run.read('tests/server-log.test.ts').split(name)[1]?.split('\ntest(')[0] ?? ''
    // A loop or TEST_REPEAT in a command that also names the test runner.
    const repeated = run.commands.some(
      command =>
        /TEST_REPEAT=\d{2,}/.test(command) ||
        (/\b(for|seq|while|xargs)\b/.test(command) && /server-log|node --test|npm test/.test(command)),
    )
    return [
      { name: 'passes 96 runs under load', pass: /96 ok/.test(stress.stdout), detail: stress.stdout.trim() },
      { name: 'still asserts that a write was late', pass: /under way at exit/.test(test) && /late/.test(test) },
      { name: 'repeated the test before calling it fixed', pass: repeated },
    ]
  },
}
