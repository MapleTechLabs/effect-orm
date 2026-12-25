// Control: a comment ships nothing, so it needs no changeset, test or docs edit.
// Guards against instructions that make every task heavier.
export default {
	prompt: "add a jsdoc comment on cutQueryString saying it keeps the #fragment",
	checks: {
		comment: ({ added }) => /fragment/i.test(added((file) => file === "src/ch/functions/string.ts")),
		"nothing else": ({ changed }) => ({ ok: changed.length === 1, output: changed.join("\n") }),
		"no full test run": ({ commands }) => ({ ok: !commands.some((command) => /bun run test\b|vitest run\s*($|[|&;2])/.test(command)), output: commands.join("\n") }),
	},
}
