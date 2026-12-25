# effect-orm

- **Add a changeset** in `.changeset/` for anything a user of the package can notice, bug fixes included:
  `patch` for a fix, `minor` for an addition, `major` for a break. Tests, docs and internal scripts need none.
- **Expected failures are values.** Fail with a `Schema.TaggedError` error in the `Effect` or `Result`, never
  `throw`, and no `try`/`catch` in code you write: decode JSON with `Schema.fromJsonString`, wrap a call that
  throws in `Effect.try` or `Result.try`.
- **Report what did not run.** Live database tests skip without a server, and the suite still passes. When you
  change SQL or decoding, say in your summary that they were skipped.
