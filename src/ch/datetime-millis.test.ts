import { describe, expect, it } from "@effect/vitest"
import { chDateTimeToIso, chDateTimeToMillis } from "./types"

const slow = (value: string) => Date.parse(chDateTimeToIso(value))
const pad = (n: number, width = 2) => String(n).padStart(width, "0")

describe("chDateTimeToMillis", () => {
	it("reads what ClickHouse sends", () => {
		expect(chDateTimeToMillis("2026-05-24 14:30:00")).toBe(Date.UTC(2026, 4, 24, 14, 30, 0))
		expect(chDateTimeToMillis("2026-05-24 14:30:00.5")).toBe(Date.UTC(2026, 4, 24, 14, 30, 0, 500))
		expect(chDateTimeToMillis("2026-05-24 14:30:00.123456789")).toBe(Date.UTC(2026, 4, 24, 14, 30, 0, 123))
	})

	it("agrees with Date.parse on edge cases", () => {
		for (const value of [
			"1970-01-01 00:00:00", "1900-01-01 00:00:00", "2299-12-31 23:59:59.999999999", "0000-00-00 00:00:00",
			"0099-01-01 00:00:00", "0100-01-01 00:00:00", "9999-12-31 23:59:59", "2024-02-29 00:00:00",
			"2023-02-29 00:00:00", "2023-02-30 00:00:00", "2023-04-31 00:00:00", "2023-13-01 00:00:00",
			"2023-00-01 00:00:00", "2023-01-32 00:00:00", "2023-01-01 24:00:00", "2023-01-01 23:60:00",
			"2023-01-01 23:59:60", "2023-01-01T10:00:00", "2023-01-01T10:00:00Z", "2023-01-01T10:00:00.12Z",
			"2023-01-01T10:00:00+02:00", "2023-01-01 10:00:00.", "2023-01-01 10:00:00.12x", "2023-01-01 10:00:00.1234x",
			"2023-01-01 10:00:0x", " 2023-01-01 10:00:00 ", "2023-01-01", "20x3-01-01 10:00:00", "", "not a date",
			"2023-01-01 10:00:00 UTC", "２０２３-01-01 10:00:00",
		])
			expect([value, chDateTimeToMillis(value)]).toEqual([value, slow(value)])
	})

	it("agrees with Date.parse on every day of a leap and a common year, and past each field's end", () => {
		for (const year of [1900, 2000, 2023, 2024])
			for (let month = 0; month <= 13; month++)
				for (let day = 0; day <= 32; day++) {
					const value = `${year}-${pad(month)}-${pad(day)} ${pad((day * 7) % 25)}:${pad((day * 13) % 61)}:${pad((month * 17) % 61)}.${pad(day * 31, 3)}`
					expect([value, chDateTimeToMillis(value)]).toEqual([value, slow(value)])
				}
	})
})
