#!/usr/bin/env node
// Runs Claude Code against synthetic tasks in throwaway copies of this repo and
// scores what it leaves behind. See README.md.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { distHash } from "./checks.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")
const { values: args, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		case: { type: "string", multiple: true },
		variant: { type: "string", default: "repo" },
		trials: { type: "string", default: "3" },
		concurrency: { type: "string", default: "2" },
		model: { type: "string", default: "claude-opus-5-6" },
		effort: { type: "string", default: "medium" },
		timeout: { type: "string", default: "90" },
		// Outside any repo or home folder, so no parent CLAUDE.md or AGENTS.md leaks in.
		work: { type: "string", default: "/private/tmp/effect-orm-evals" },
		out: { type: "string", default: join(here, "results") },
		// Prefix for the heavy commands (copying, grading, and every bun, bunx and npx call an
		// agent makes), e.g. `lockf -k /tmp/evals.lock` to run them one at a time.
		wrap: { type: "string", default: process.env.EVAL_WRAP ?? "" },
		check: { type: "boolean", default: false },
		keep: { type: "boolean", default: false },
		// Internal: the runner calls itself so that copying and grading go through --wrap.
		step: { type: "string" },
		dir: { type: "string" },
	},
})

/** Files that steer an agent; a variant replaces all of them. */
const steering = ["AGENTS.md", "CLAUDE.md", ".claude", ".mcp.json"]

const sh = (command, argv, cwd, env = process.env) => {
	const run = spawnSync(command, argv, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28 })
	return { ok: run.status === 0, output: `${run.stdout ?? ""}${run.stderr ?? ""}${run.error ?? ""}` }
}
const must = (command, argv, cwd) => {
	const run = sh(command, argv, cwd)
	if (!run.ok) throw new Error(`${command} ${argv.join(" ")}\n${run.output}`)
	return run.output
}

// Nothing a trial does may change a file outside its own session folder.

/** `path` with its links resolved, refused unless it is inside `parent`. */
const inside = (parent, path) => {
	let existing = resolve(path)
	while (!existsSync(existing)) existing = dirname(existing)
	const real = realpathSync(existing)
	const top = realpathSync(parent)
	if (real !== top && !real.startsWith(top + sep)) throw new Error(`refusing to write outside ${top}: ${path} is ${real}`)
	return path
}

/** Refuses a folder with a way out: a symlink (dangling or not) or a hard link to a file elsewhere. */
const refuseOutsideLinks = (dir) => {
	const top = realpathSync(dir)
	const shared = new Map()
	for (const entry of readdirSync(top, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name)
		if (entry.isSymbolicLink()) inside(top, existsSync(path) ? path : resolve(entry.parentPath, readlinkSync(path)))
		else if (entry.isFile()) {
			const { nlink, ino } = lstatSync(path)
			if (nlink > 1) shared.set(ino, { path, nlink, seen: (shared.get(ino)?.seen ?? 0) + 1 })
		}
	}
	for (const { path, nlink, seen } of shared.values())
		if (seen < nlink) throw new Error(`refusing to use ${top}: ${path} is hard-linked to a file outside it`)
}

/**
 * node_modules for the copies, installed once per lockfile. Bun can be set to link packages from a
 * store every repo shares; the template turns that off for itself, so a copy of it stands alone.
 */
const noSharedStore = "[install]\nglobalStore = false\n"
const makeTemplate = (dir) => {
	inside(args.work, dir)
	mkdirSync(dir, { recursive: true })
	for (const file of ["package.json", "bun.lock", "patches"]) cpSync(join(root, file), join(dir, file), { recursive: true })
	writeFileSync(join(dir, "bunfig.toml"), noSharedStore)
	// The install itself goes behind --wrap, so a limiter that treats installs specially sees one.
	const [command, ...argv] = [...args.wrap.split(" ").filter(Boolean), "bun", "install", "--frozen-lockfile", "--cwd", dir]
	for (;;) {
		const { status } = spawnSync(command, argv, { cwd: dir, stdio: "inherit" })
		if (status === 0) break
		if (status !== 75) throw new Error(`the template install exited with ${status}`)
	}
	refuseOutsideLinks(dir)
	writeFileSync(join(dir, "ready"), "")
}
const templateDir = () => join(args.work, `template-${createHash("sha256").update(readFileSync(join(root, "bun.lock"))).update(readFileSync(join(root, "package.json"))).digest("hex").slice(0, 12)}`)

/** All a trial needs of ~/.claude. Not settings, skills, plugins, memory or other projects. */
const claudeState = ["session-env", "shell-snapshots"]

/** Runs a command that the OS stops from writing outside the session folder. */
const confine = (session, command) => {
	if (process.platform !== "darwin") throw new Error("Trials are confined with sandbox-exec, which only macOS has.")
	const claude = join(realpathSync(homedir()), ".claude")
	const profile = [
		"(version 1)", "(allow default)", "(deny file-write*)",
		`(allow file-write* (subpath ${JSON.stringify(realpathSync(session))}) (regex #"^/private/tmp/claude-[0-9]+/-private-tmp-effect-orm-evals") (regex #"^/private/tmp/claude-[0-9a-f]+-cwd$") (subpath "/dev")`,
		...claudeState.map((name) => `(subpath ${JSON.stringify(join(claude, name))})`),
		")",
	].join("\n")
	return ["/usr/bin/sandbox-exec", "-p", profile, ...command]
}

const which = (name) => must("/usr/bin/which", [name], root).trim()

/** Commands put first on PATH: builds go through `--wrap`; docker and gh are unavailable. */
const makeBin = (dir) => {
	mkdirSync(dir, { recursive: true })
	const write = (name, body) => {
		writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
		chmodSync(join(dir, name), 0o755)
	}
	// Exit code 75 (EX_TEMPFAIL): the wrapper never started the command, so ask again.
	// A wrapped command that calls bun again runs under the wrapper it already has.
	const retry = (name) => `[ -n "$EVAL_WRAPPED" ] && exec ${which(name)} "$@"\nexport EVAL_WRAPPED=1\nwhile :; do ${args.wrap} ${which(name)} "$@"; code=$?; [ $code -eq 75 ] || exit $code; sleep 5; done`
	if (args.wrap) for (const name of ["bun", "bunx", "npx"]) write(name, retry(name))
	write("docker", 'echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1')
	write("gh", 'echo "gh: not logged in" >&2; exit 1')
}

/** The working tree as one commit, without evals/, its steering files taken from the variant. */
const makeRepo = (dir, variant, setup) => {
	inside(args.work, dir)
	mkdirSync(dir, { recursive: true })
	const files = must("git", ["ls-files", "-co", "--exclude-standard"], root).split("\n").filter(Boolean)
	for (const file of files) {
		if (file.startsWith("evals/") || !existsSync(join(root, file))) continue
		cpSync(join(root, file), join(dir, file))
	}
	if (variant !== "repo") {
		for (const file of steering) rmSync(join(dir, file), { recursive: true, force: true })
		const overlay = join(here, "variants", variant)
		for (const file of steering) if (existsSync(join(overlay, file))) cpSync(join(overlay, file), join(dir, file), { recursive: true })
	}
	const edit = (file, from, to) => {
		const path = inside(dir, join(dir, file))
		const text = readFileSync(path, "utf8")
		if (text.split(from).length !== 2) throw new Error(`setup: expected one match in ${file}: ${from.slice(0, 80)}`)
		writeFileSync(path, text.replace(from, () => to))
	}
	/** Removes the text from `from` up to, not including, `to`. */
	const cut = (file, from, to) => {
		const text = readFileSync(join(dir, file), "utf8")
		const start = text.indexOf(from)
		const end = to === undefined ? text.length : text.indexOf(to, start)
		if (start < 0 || end < 0) throw new Error(`setup: nothing to cut in ${file}: ${from.slice(0, 80)}`)
		edit(file, text.slice(start, end), "")
	}
	setup?.({ dir, edit, cut })
	// A copy, never a link: an agent may run an install or edit a dependency. On APFS it shares
	// disk blocks until something writes to it. Links inside it stay relative, so stay inside.
	cpSync(join(templateDir(), "node_modules"), join(dir, "node_modules"), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
	// A build of the code before the task, as a working checkout has.
	cpSync(join(root, "dist"), join(dir, "dist"), { recursive: true })
	must("git", ["init", "-q", "-b", "main"], dir)
	// No background cleanup: it deletes files while the link check reads them.
	must("git", ["config", "gc.auto", "0"], dir)
	must("git", ["config", "maintenance.auto", "false"], dir)
	// An install inside the copy must not reach the shared store either.
	writeFileSync(join(dir, "bunfig.toml"), noSharedStore)
	writeFileSync(join(dir, ".git/info/exclude"), "bunfig.toml\n")
	must("git", ["add", "-A"], dir)
	must("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.com", "commit", "-qm", "base"], dir)
	const base = must("git", ["rev-parse", "HEAD"], dir).trim()
	refuseOutsideLinks(dir)
	return base
}

const cleanEnv = (bin) => {
	const env = {}
	for (const [key, value] of Object.entries(process.env)) {
		// The CLI's own sign-in only: no inherited API key, proxy or parent session.
		if (!/^(ANTHROPIC|CLAUDE|EFFECT_ORM|AI_AGENT)/.test(key)) env[key] = value
	}
	return {
		...env,
		PATH: [bin, env.PATH].join(delimiter),
		TMPDIR: join(dirname(bin), "tmp"),
		BASH_DEFAULT_TIMEOUT_MS: "3000000",
		BASH_MAX_TIMEOUT_MS: "3000000",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
	}
}

const runClaude = (dir, bin, prompt, variant, log) =>
	new Promise((done) => {
		const overlay = join(here, "variants", variant)
		const argv = [
			"-p", prompt, "--model", args.model, "--effort", args.effort,
			"--output-format", "stream-json", "--verbose", "--no-session-persistence",
			"--setting-sources", "project", "--strict-mcp-config", "--permission-mode", "bypassPermissions",
			"--disallowedTools", "Agent,Task,Workflow,WebFetch,WebSearch,Bash(git push:*),Bash(npm publish:*)",
			// A login shell may rebuild PATH; this hook puts ours back in front.
			"--settings", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo 'export PATH="${bin}:$PATH"' >> "$CLAUDE_ENV_FILE"` }] }] } }),
		]
		if (existsSync(join(dir, ".mcp.json"))) argv.push("--mcp-config", join(dir, ".mcp.json"))
		if (existsSync(join(overlay, "system-prompt.md"))) argv.push("--append-system-prompt", readFileSync(join(overlay, "system-prompt.md"), "utf8"))
		const [command, ...rest] = confine(dirname(dir), [which("claude"), ...argv])
		const child = spawn(command, rest, { cwd: dir, env: cleanEnv(bin), stdio: ["ignore", "pipe", "pipe"], detached: true })
		let out = ""
		let timedOut = false
		child.stdout.on("data", (chunk) => (out += chunk))
		child.stderr.on("data", (chunk) => (out += chunk))
		const timer = setTimeout(() => {
			timedOut = true
			process.kill(-child.pid, "SIGTERM")
		}, Number(args.timeout) * 60_000)
		child.on("close", () => {
			clearTimeout(timer)
			writeFileSync(log, out)
			const events = out.split("\n").flatMap((line) => {
				try {
					return [JSON.parse(line)]
				} catch {
					return []
				}
			})
			const result = events.findLast((event) => event.type === "result")
			const commands = events.flatMap((event) =>
				event.type === "assistant" ? event.message.content.filter((block) => block.type === "tool_use" && block.name === "Bash").map((block) => block.input.command ?? "") : [],
			)
			done({
				// A trial the CLI could not finish says nothing about the instructions: not scored.
				infra: timedOut ? "timeout" : !result ? "no result" : result.is_error ? String(result.result).slice(0, 200) : undefined,
				final: result?.result ?? "", commands, turns: result?.num_turns, tokens: result?.usage?.output_tokens, ms: result?.duration_ms,
			})
		})
	})

/** Everything a case's checks may read. */
const context = (dir, base, agent, bin) => {
	must("git", ["add", "-AN"], dir)
	const status = must("git", ["diff", "--name-status", "--no-renames", base], dir).trim().split("\n").filter(Boolean).map((line) => line.split("\t"))
	const env = cleanEnv(bin)
	const read = (file) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "")
	const run = (command, ...argv) => sh(command, argv, dir, env)
	const added = (filter) =>
		status.filter(([kind, file]) => kind !== "D" && filter(file)).map(([, file]) =>
			must("git", ["diff", "-U0", base, "--", file], dir).split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n"),
		).join("\n")
	return {
		// Taken before any check runs: vitest and the doc checks build dist/ themselves.
		leftBuild: distHash(dir),
		dir, read, run, added, final: agent.final, commands: agent.commands,
		changed: status.map(([, file]) => file),
		changesets: status.filter(([kind, file]) => kind === "A" && /^\.changeset\/(?!README).*\.md$/.test(file)).map(([, file]) => read(file)),
		/** Lines matching a JavaScript regex in the files a glob list covers, as `file:line:text`. */
		grep: (pattern, paths) => {
			const listed = spawnSync("git", ["-c", "submodule.recurse=false", "ls-files", "-co", "--exclude-standard", "--", ...paths], { cwd: dir, encoding: "utf8" })
			const files = listed.stdout.split("\n").filter((file) => file && existsSync(join(dir, file)))
			// A path that matches nothing is a broken check, not an answer.
			if (listed.status !== 0 || files.length === 0) throw new Error(`no files for ${paths.join(" ")}: ${listed.stderr}`)
			return files.flatMap((file) => read(file).split("\n").flatMap((line, index) => (pattern.test(line) ? [`${file}:${index + 1}:${line}`] : []))).join("\n")
		},
		/** Runs a hidden test against the source tree. */
		hidden: (source) => {
			const file = "src/zz-eval-hidden.test.ts"
			inside(dir, join(dir, file))
			writeFileSync(join(dir, file), source)
			const result = run("bunx", "vitest", "run", file)
			rmSync(join(dir, file))
			return result
		},
	}
}

const load = async (name) => ({ name, ...(await import(pathToFileURL(join(here, "cases", `${name}.mjs`)))).default })
const json = (file) => JSON.parse(readFileSync(file, "utf8"))

if (args.step === "confine") {
	// node evals/run.mjs --step confine --dir <session> -- <command>: tries the confinement by hand.
	const [command, ...rest] = confine(args.dir, positionals)
	process.exit(spawnSync(command, rest, { cwd: args.dir, stdio: "inherit" }).status ?? 1)
}
if (args.step === "guard") {
	refuseOutsideLinks(args.dir)
	console.log(`no links out of ${args.dir}`)
	process.exit(0)
}
if (args.step === "template") {
	makeTemplate(templateDir())
	process.exit(0)
}
if (args.step === "prepare") {
	writeFileSync(`${args.dir}.base`, makeRepo(args.dir, args.variant, (await load(args.case[0])).setup))
	process.exit(0)
}
if (args.step === "grade") {
	const item = await load(args.case[0])
	const agent = json(`${args.dir}.agent.json`)
	const ctx = context(args.dir, readFileSync(`${args.dir}.base`, "utf8"), agent, join(dirname(args.dir), "bin"))
	writeFileSync(`${args.dir}.diff`, must("git", ["diff", readFileSync(`${args.dir}.base`, "utf8")], args.dir))
	const checks = {}
	for (const [name, check] of Object.entries(item.checks)) {
		let result
		try {
			result = await check(ctx)
		} catch (error) {
			// A check that cannot run must not pass for a failure of the agent.
			console.error(`${item.name}: the check "${name}" broke`)
			throw error
		}
		checks[name] = typeof result === "object" ? result.ok : Boolean(result)
		if (!checks[name] && result?.output) writeFileSync(`${args.dir}.${name.replaceAll(/[^a-zA-Z]+/g, "-")}.log`, result.output)
	}
	writeFileSync(`${args.dir}.checks.json`, JSON.stringify(checks))
	if (!args.keep) rmSync(inside(args.work, args.dir), { recursive: true, force: true })
	process.exit(0)
}

const names = readdirSync(join(here, "cases")).filter((file) => file.endsWith(".mjs")).map((file) => file.slice(0, -4))
const cases = await Promise.all((args.case ?? names).map(load))
if (!existsSync(join(root, "dist"))) throw new Error("dist/ is missing: run `bun run build` first")
mkdirSync(args.work, { recursive: true })
mkdirSync(args.out, { recursive: true })
const session = mkdtempSync(join(args.work, `${args.variant}-`))
const bin = join(session, "bin")
makeBin(bin)
mkdirSync(join(session, "tmp"))

const step = (name, item, dir) =>
	new Promise((done, fail) => {
		const argv = [fileURLToPath(import.meta.url), "--step", name, "--dir", dir, "--case", item.name, "--variant", args.variant, ...(args.keep ? ["--keep"] : [])]
		// Grading runs code the agent wrote, so it is confined too.
		const own = [process.execPath, ...argv]
		const command = [...args.wrap.split(" ").filter(Boolean), ...(name === "grade" ? confine(session, own) : own)]
		const start = () =>
			spawn(command[0], command.slice(1), { cwd: root, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, EVAL_WRAPPED: "1" } }).on("error", fail).on("close", (code) =>
				code === 0 ? done() : code === 75 ? setTimeout(start, 5000) : fail(new Error(`${name} ${item.name} exited with ${code}`)),
			)
		start()
	})

if (!existsSync(join(templateDir(), "ready"))) makeTemplate(templateDir())

const trial = async (item, index) => {
	const id = `${item.name}-${index}`
	const dir = join(session, id)
	await step("prepare", item, dir)
	// --check scores the untouched repo: every case has to fail before an agent works on it.
	refuseOutsideLinks(dir)
	const agent = args.check ? { final: "", commands: [] } : await runClaude(dir, bin, item.prompt, args.variant, join(session, `${id}.jsonl`))
	writeFileSync(`${dir}.agent.json`, JSON.stringify(agent, null, "\t"))
	let checks = {}
	if (!agent.infra) {
		await step("grade", item, dir)
		checks = json(`${dir}.checks.json`)
	} else if (!args.keep) rmSync(inside(session, dir), { recursive: true, force: true })
	const { commands, ...rest } = agent
	const record = { case: item.name, trial: index, variant: args.variant, model: args.model, effort: args.effort, checks, ...rest }
	console.log(`${agent.infra ? `INFRA (${agent.infra})` : Object.values(checks).every(Boolean) ? "PASS" : "FAIL"} ${id} ${Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name).join(", ")}`)
	return record
}

const queue = Array.from({ length: args.check ? 1 : Number(args.trials) }, (_, index) => cases.map((item) => () => trial(item, index + 1))).flat()
const records = []
const save = () => writeFileSync(join(session, "results.json"), JSON.stringify(records, null, "\t"))
await Promise.all(
	Array.from({ length: Number(args.concurrency) }, async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			records.push(await next())
			save()
		}
	}),
)
records.sort((a, b) => a.case.localeCompare(b.case) || a.trial - b.trial)
save()

const scored = records.filter((record) => !record.infra)
const ratio = (list) => `${list.filter(Boolean).length}/${list.length}`
console.log(`\n| case | trials passed | checks passed | failing checks |\n| --- | --- | --- | --- |`)
for (const { name } of cases) {
	const mine = scored.filter((record) => record.case === name)
	const failing = {}
	for (const record of mine) for (const [check, ok] of Object.entries(record.checks)) if (!ok) failing[check] = (failing[check] ?? 0) + 1
	console.log(`| ${name} | ${ratio(mine.map((record) => Object.values(record.checks).every(Boolean)))} | ${ratio(mine.flatMap((record) => Object.values(record.checks)))} | ${Object.entries(failing).map(([check, n]) => `${check} ×${n}`).join(", ")} |`)
}
console.log(`| **total** | ${ratio(scored.map((record) => Object.values(record.checks).every(Boolean)))} | ${ratio(scored.flatMap((record) => Object.values(record.checks)))} | |`)
if (scored.length < records.length) console.log(`\n${records.length - scored.length} trial(s) not scored: the CLI did not finish.`)
if (!args.check) {
	const file = join(args.out, `${args.variant}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
	// Final messages stay in the work folder; the saved file is scores only.
	writeFileSync(file, `${JSON.stringify(records.map(({ final, ...record }) => record), null, "\t")}\n`)
	console.log(`\nScores: ${file}\nLogs: ${session}`)
}
