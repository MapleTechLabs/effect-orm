// Test files share worker processes (vitest.config.ts). This fails a file that leaves the process changed for the next one.
import { afterAll } from "vitest"
import { changedState, readProcessState } from "./process-state"

const before = readProcessState()

// Registered before any hook of the test file, so it runs after all of them.
afterAll(() => {
	const changed = changedState(before, readProcessState())
	if (changed.length > 0) throw new Error(`This test file changed its process and did not change it back: ${changed.join(", ")}`)
})
