#!/usr/bin/env node
// Builds `dist/` when a source file is newer than it. The tests, the type check of `tests/` and the
// documentation checks import the built package, so on an old build they pass or fail on the old code.
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
// Those checks also run side by side, and a build empties `dist/` first: one builds, the others wait.
const lock = join(root, "node_modules/.fresh-build-lock")
const changed = (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0

const isFresh = () => {
	const built = changed(join(root, "dist/clickhouse.mjs"))
	// Folders are listed too: removing a file changes only the folder it was in.
	const sources = readdirSync(join(root, "src"), { recursive: true })
		.filter((path) => !/\.test(-d)?\.ts$/.test(path))
		.map((path) => join("src", path))
	return (
		built > 0 &&
		["package.json", "bun.lock", "tsdown.config.ts", "tsconfig.json", ...sources].every((path) => changed(join(root, path)) <= built) &&
		// Asked last: a build that is still writing holds the lock.
		changed(lock) === 0
	)
}

const takeLock = () => {
	try {
		mkdirSync(lock)
		return true
	} catch (error) {
		if (error.code !== "EEXIST") throw error
		// Left behind by a build that was killed; a build takes seconds.
		if (Date.now() - changed(lock) > 120_000) rmSync(lock, { recursive: true, force: true })
		return false
	}
}

export default function freshBuild() {
	while (!isFresh()) {
		if (!takeLock()) {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
			continue
		}
		try {
			console.error("dist/ is older than src/: building it first.")
			execFileSync(join(root, "node_modules/.bin/tsdown"), ["--logLevel", "warn"], { cwd: root, stdio: "inherit" })
			return
		} finally {
			rmSync(lock, { recursive: true, force: true })
		}
	}
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) freshBuild()
