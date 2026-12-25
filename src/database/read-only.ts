// Whether a Postgres SELECT is sure to write nothing, read off its final SQL.
//
// A SELECT can write: through a CTE (`WITH x AS (UPDATE ...)`) or a function
// it calls. Either can arrive in SQL the caller wrote inside a built query, so
// the text is checked rather than how it was built. The check only ever errs
// one way: what it does not know, it takes for a write.

/** Words that may stand before a parenthesis: SQL's own, then built-in functions that only read. */
const KNOWN = new Set(
	(
		"all and any as between by case cross distinct else except exists filter from group having ilike in intersect is join lateral like " +
		"limit materialized not offset on or order over partition recursive select some then union using values when where with within " +
		"abs array_agg array_length avg bool_and bool_or btrim cardinality cast ceil ceiling char char_length coalesce concat concat_ws " +
		"count cume_dist date_bin date_part date_trunc decimal dense_rank extract first_value floor greatest json_agg json_build_array " +
		"json_build_object jsonb_agg jsonb_array_length jsonb_build_array jsonb_build_object jsonb_set lag last_value lead least left length " +
		"lower lpad ltrim max md5 min mod now nth_value ntile nullif numeric percent_rank percentile_cont percentile_disc position power " +
		"rank regexp_replace replace right round row row_number rpad rtrim sign split_part sqrt starts_with stddev string_agg strpos " +
		"substring sum time timestamp timestamptz to_char to_date to_json to_jsonb to_timestamp trim trunc unnest upper varchar variance"
	).split(" "),
)

const WRITES = /\b(?:insert|update|delete|merge|into)\b/i
// A second statement, or a comment that could stand between a function and its parenthesis.
const HIDES = /;|--|\/\*/
// What stands before each parenthesis: a word (with the dot of `schema.word`), or one character.
const BEFORE_PARENTHESIS = /((?:\.\s*)?[\p{L}\p{N}_$]+|\S)?\s*\(/gu

export const onlyReads = (sql: string): boolean => {
	if (WRITES.test(sql) || HIDES.test(sql)) return false
	for (const [, before] of sql.matchAll(BEFORE_PARENTHESIS)) {
		if (before === undefined || /^[(,=<>+*/%|&-]$/.test(before)) continue
		if (!KNOWN.has(before.toLowerCase())) return false
	}
	return true
}
