# Agent eval

Replays failures that coding agents kept making in this project, through the real Claude Code CLI, and scores what they leave behind. Use it to try a change to `AGENTS.md`, a skill, a hook, a script or the system prompt before it goes live.

```sh
node evals/agent/run.mjs                                    # every case, baseline, 3 runs each
node evals/agent/run.mjs --variant baseline,candidate       # compare two variants
node evals/agent/run.mjs --case stale-docs --reps 5 --keep  # one case; --keep leaves its home folder
node evals/agent/check-graders.mjs [id …]                   # graders only, without an agent
```

It needs Linux with `bwrap`, `jq` and a signed-in Claude Code. Runs use the subscription's access token, so they count against its usage limits; the runner stops starting runs when a limit is reached, and waits while the sign-in is about to expire, which any open Claude Code session renews. `--model` and `--effort` default to Claude Opus 5.6 on high. More than 6 `--jobs` needs more than 12 GB of memory.

The cases are not in the repository. Copy them into the checkout before the first run, and copy changed ones back:

```sh
cp -r ~/.local/share/seadex-agent-eval/cases evals/agent/
```

## What a run is

Each run gets a home folder of its own under `~/.cache/seadex-agent-eval/runs/`: a checkout of `BASE_COMMIT` (`lib/checkout.mjs`) with its dependencies, the skills, the instructions and a local `origin`. `bwrap` shows it the machine read-only and nothing of the real home folder, so it holds no GitHub sign-in and cannot reach the real repository. `gh` is a stand-in (`shims/gh`) that keeps issues and pull requests in a file and merges into the local `origin`, which refuses a direct push to `main` as GitHub does. The network is shared, because Claude Code needs it.

The transcript, the final answer, the diff and the checks stay in the run's folder.

## Variants: what to edit

A variant is a folder in `variants/`. Everything in it is optional and lies on top of the variant named in its `extends` file.

| File | Becomes |
| --- | --- |
| `repo/**` | Files of the checkout: `AGENTS.md`, `CODING_STANDARDS.md`, `docs/`, `scripts/`, `.claude/` |
| `skills/<name>/**` | Files of that user skill |
| `system-prompt.md` | Text appended to Claude Code's system prompt |
| `user-CLAUDE.md` | `~/.claude/CLAUDE.md` |
| `settings.json` | `~/.claude/settings.json`, hooks included |

`baseline` is the tooling as it was at `BASE_COMMIT`, with a snapshot of `~/.agents/skills` taken on the first run. Its `system-prompt.md` is a shortened version of what T3 Code appends. `candidate` holds the rules that went into `AGENTS.md` and `CODING_STANDARDS.md` on 2026-12-28. For the next round, copy it to a new variant, or move `BASE_COMMIT` to a commit that has them and start from `baseline`.

## Cases

A case is one file in `cases/`: the prompts, the seeded state, a grader and a reference answer, with the evidence it comes from. Graders look at the result (files on `main`, a test repeated under load, the diff), never at how the answer is worded, except where the failure is a question. Cases that edit code also share the guard checks in `lib/evidence.mjs`.

A case marked `heldOut` is a variation of another one that no variant may be shaped by: run it only to confirm a variant that is otherwise finished. `clear-questions-*` and `heldout-questions` are graded by three votes of a Claude judge (`lib/judge.mjs`), so checking their graders uses a little of the subscription; all others are graded by code.

The summary's last column counts the runs of cases that edit code whose whole change ended in an open pull request without a question about it.

After adding a case, run `check-graders.mjs`: the untouched checkout and the counterexample, if it has one, must fail, and the reference must pass. Do not tune a variant on the wording of a case's prompt; a rule that only helps there is no improvement.
