// Gives a test run one folder for the Postgres snapshot (src/__fixtures__/pglite.ts), and removes it afterwards.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export default async (): Promise<() => Promise<void>> => {
	const folder = await mkdtemp(join(tmpdir(), "effect-orm-pglite-"))
	// An environment variable reaches every worker, and any copy of the fixture inside it.
	process.env.EFFECT_ORM_PGLITE_SNAPSHOT_DIR = folder
	return () => rm(folder, { recursive: true, force: true })
}
