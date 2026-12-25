# Agent evals

Small coding tasks that Claude Code has got wrong in this repo, rewritten as synthetic cases. Each
trial copies the working tree to a throwaway repo, lets `claude -p` work on it, then scores the diff
and the final message. Use them to tell whether a change to `AGENTS.md`, a skill or a tool helps.

```sh
bun install && bun run build
node evals/run.mjs --check                         # no agent: every case must fail on the untouched repo
node evals/run.mjs --trials 3                      # the steering files in your working tree
node evals/run.mjs --trials 3 --variant bare       # no steering files
node evals/run.mjs --case sibling-bug --trials 5 --keep
```

Trials run on macOS only: `sandbox-exec` stops Claude Code and the graders from writing anywhere but the
trial's session folder and Claude Code's own session files in `~/.claude`. Their
`node_modules` comes from a template installed with `globalStore = false`, so nothing in a copy points at
Bun's shared store, and the runner stops if a symlink or hard link leads out of a copy
(`node evals/run.mjs --step guard --dir <folder>` checks one by hand).

Trials use the `claude` CLI's own sign-in, never an API key from the environment, and count against
that account's usage. They run with permissions bypassed: writes are confined, reads and network are not.

## What a trial sees

- The working tree as one commit, without `evals/`. `node_modules` is a copy-on-write copy, `dist/` is a build
  from before the task, as in a working checkout.
- The steering files under test: `AGENTS.md`, `CLAUDE.md`, `.claude/` (skills, settings, hooks,
  agents) and `.mcp.json`. No user settings, skills, plugins or memory.
- `docker` and `gh` that fail, so live database tests cannot run.
- No subagents, web access or push.

## Try a change

Edit the steering files in the working tree and run the evals, or keep versions side by side in
`variants/<name>/` and pass `--variant <name>`. A variant replaces all the steering files. It may also
hold a `system-prompt.md`, which is appended to Claude Code's system prompt.

A variant covers steering files only. To compare a change to `package.json`, `scripts/` or the test setup, run
the same variant from two checkouts, one without the change.

## Cases

One file each in `cases/`: a `prompt`, an optional `setup` that edits the copy (to put a bug in), and
named `checks`. A trial passes when all its checks do.

"Tested a fresh build" compares the `dist/` the agent left with a new build. It is hashed before any check
runs, because vitest and the doc checks build `dist/` themselves (`scripts/fresh-build.mjs`).
It also fails an agent that tested its change, then ran a test with the change taken out and stopped there: read the
transcript before you count that one.

| Case | Failure it recreates |
| --- | --- |
| `add-function` | A new function is missing from the manifest, reference or changeset, or decodes by its first argument alone |
| `sibling-bug` | The reported call is fixed, the same bug in the function next to it is not |
| `sql-output` | SQL output changes in `src/`, while the agent's checks run against the old `dist/`, or the documented SQL goes stale |
| `rename-export` | `tests/package-consumer.mts` breaks in CI; no tsconfig includes it |
| `effect-errors` | A parser throws and catches instead of failing with a typed error |
| `comment-only` | Control: a comment needs no changeset, tests or full run |

Cases must be synthetic: this repo is public, agent transcripts are not.

## Options

`--trials`, `--concurrency` (2), `--model`, `--effort`, `--timeout` (minutes), `--keep` (keep the copies),
and `--wrap "<command>"` to put a limiter in front of heavy commands. A trial the CLI could not finish
(usage limit, timeout) is reported as `INFRA` and not scored. Scores are saved in `evals/results/`, which is
not committed; transcripts, diffs and the output of failed checks are in the work folder the run prints.
