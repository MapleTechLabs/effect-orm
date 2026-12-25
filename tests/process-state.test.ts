import { tmpdir } from "node:os"
import { expect, it, vi } from "vitest"
import { changedState, readProcessState } from "./process-state"

/** What the check reports after `change`, and that nothing is left once `restore` ran. */
const reported = (change: () => void, restore: () => void): ReadonlyArray<string> => {
	const before = readProcessState()
	try {
		change()
		return changedState(before, readProcessState())
	} finally {
		restore()
		expect(changedState(before, readProcessState())).toEqual([])
	}
}

it("reports what a test file leaves changed", () => {
	const cwd = process.cwd()
	const listener = () => {}
	const shared = globalThis as { leaked?: number }
	expect(reported(() => { process.env.LEAKED = "1" }, () => { delete process.env.LEAKED })).toEqual(["process.env.LEAKED"])
	expect(reported(() => { shared.leaked = 1 }, () => { delete shared.leaked })).toEqual(["globalThis.leaked"])
	expect(reported(() => process.chdir(tmpdir()), () => process.chdir(cwd))).toEqual(["working directory"])
	expect(reported(() => process.on("warning", listener), () => process.off("warning", listener))).toEqual(['process "warning" listeners'])
	expect(reported(() => { vi.spyOn(console, "error").mockImplementation(() => {}) }, () => vi.restoreAllMocks())).toEqual(["console.error"])
	expect(reported(() => { vi.useFakeTimers() }, () => vi.useRealTimers())).toContain("globalThis.Date")
})
