#!/usr/bin/env node
// Builds `dist/` when a source file is newer than it. The tests, the type check of `tests/` and the
// documentation checks import the built package, so on an old build they pass or fail on the old code.
import { execFileSync } from "node:child_process"
import { readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
// Those checks also run side by side, and a build empties `dist/` first: one builds, the others wait.
const lock = join(root, "node_modules/.fresh-build-lock")
const changed = (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0

const isBuilt = () => {
	const built = changed(join(root, "dist/clickhouse.mjs"))
	// Folders are listed too: removing a file changes only the folder it was in.
	const sources = readdirSync(join(root, "src"), { recursive: true })
		.filter((path) => !/\.test(-d)?\.ts$/.test(path))
		.map((path) => join("src", path))
	return (
		built > 0 &&
		["package.json", "bun.lock", "tsdown.config.ts", "tsconfig.json", ...sources].every((path) => changed(join(root, path)) <= built)
	)
}

// The lock is a link whose target is the process id: created whole, or not at all.
const owner = () => {
	try {
		return readlinkSync(lock)
	} catch (error) {
		if (error.code === "ENOENT") return undefined
		throw error
	}
}

const isRunning = (pid) => {
	try {
		process.kill(Number(pid), 0)
		return true
	} catch (error) {
		return error.code === "EPERM"
	}
}

const releaseLock = (pid) => {
	if (owner() === pid) rmSync(lock, { force: true })
}

const takeLock = () => {
	try {
		symlinkSync(String(process.pid), lock)
		return true
	} catch (error) {
		if (error.code !== "EEXIST") throw error
		const pid = owner()
		// Left behind by a build that was killed.
		if (pid !== undefined && !isRunning(pid)) releaseLock(pid)
		return false
	}
}

export default function freshBuild() {
	// The lock is read last: a build that is still writing holds it.
	while (!isBuilt() || owner() !== undefined) {
		if (!takeLock()) {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
			continue
		}
		try {
			// Another process may have built it since.
			if (isBuilt()) return
			console.error("dist/ is older than src/: building it first.")
			execFileSync(join(root, "node_modules/.bin/tsdown"), ["--logLevel", "warn"], { cwd: root, stdio: "inherit" })
			return
		} finally {
			releaseLock(String(process.pid))
		}
	}
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) freshBuild()
