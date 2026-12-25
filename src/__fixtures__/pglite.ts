// Postgres for tests: an empty in-memory PGlite, started from a snapshot.
//
// Most of a start is `initdb` (about 1.5 s on a CI runner). The first test
// file that needs Postgres runs it and leaves the result in the run's folder;
// every database after that loads it (about 0.3 s) and shares nothing else
// with the others. Without that folder a test file makes its own snapshot.

import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PgliteClient } from "@effect/sql-pglite"
import { PGlite } from "@electric-sql/pglite"
import { Effect, Layer } from "effect"

/** PGlite takes the time zone from the host otherwise. */
const postgresqlconf = "timezone = 'UTC'"

const initialise = async (): Promise<Blob> => {
	const template = new PGlite({ postgresqlconf })
	try {
		return await template.dumpDataDir("none")
	} finally {
		await template.close()
	}
}

const load = async (): Promise<Blob> => {
	// Set by tests/pglite-snapshot.setup.ts.
	const folder = process.env.EFFECT_ORM_PGLITE_SNAPSHOT_DIR
	if (folder === undefined) return initialise()
	const file = join(folder, "snapshot.tar")
	const saved = await readFile(file).catch(() => undefined)
	if (saved !== undefined) return new Blob([saved])
	const snapshot = await initialise()
	// Renamed into place, so no other process reads half a file. Files that start together may each write one.
	const partial = `${file}.${process.pid}`
	await writeFile(partial, new Uint8Array(await snapshot.arrayBuffer()))
	await rename(partial, file)
	return snapshot
}

// On globalThis: the CLI tests load this file a second time, through the config loader.
const shared = globalThis as { effectOrmPgliteSnapshot?: Promise<Blob> }
const snapshot = (): Promise<Blob> => (shared.effectOrmPgliteSnapshot ??= load())

/** A fresh database. The caller closes it. */
export const openPglite = async (): Promise<PGlite> => PGlite.create({ postgresqlconf, loadDataDir: await snapshot() })

/** A fresh database for each call, as a `SqlClient`; its scope closes it. */
export const pgliteLayer = () =>
	Layer.unwrap(Effect.map(Effect.promise(snapshot), (loadDataDir) => PgliteClient.layer({ postgresqlconf, loadDataDir })))
