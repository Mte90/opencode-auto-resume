import { describe, it, expect } from "bun:test"
import { pluginOptionsFromConfig } from "./shared"

describe("shared.plugin-options", () => {
	it("plural wins over singular", () => {
		const raw = {
			plugins: [
				{ package: "auto-resume.v2", options: { from: "plural" } },
				{ package: "other", options: { from: "other" } },
			],
			plugin: { package: "auto-resume.v2", options: { from: "singular" } },
		}

		const result = pluginOptionsFromConfig(raw, "auto-resume.v2")
		expect(result).toEqual({ from: "plural" })
	})

	it("singular alone works", () => {
		const raw = {
			plugin: { package: "auto-resume.v2", options: { from: "singular-only" } },
		}

		const result = pluginOptionsFromConfig(raw, "auto-resume.v2")
		expect(result).toEqual({ from: "singular-only" })
	})

	it("no match returns {}", () => {
		const raw = {
			plugins: [{ package: "other", options: { from: "other" } }],
			plugin: { from: "other-plugin-no-options" },
		}

		const result = pluginOptionsFromConfig(raw, "auto-resume.v2")
		expect(result).toEqual({})
	})

	it("malformed raw returns {}", () => {
		const raw = "not an object"
		const result = pluginOptionsFromConfig(raw, "auto-resume.v2")
		expect(result).toEqual({})

		const raw2 = null
		const result2 = pluginOptionsFromConfig(raw2, "auto-resume.v2")
		expect(result2).toEqual({})

		const raw3 = []
		const result3 = pluginOptionsFromConfig(raw3, "auto-resume.v2")
		expect(result3).toEqual({})
	})

	it("handles missing options in entry", () => {
		const raw = {
			plugins: [{ package: "auto-resume.v2", options: undefined }],
		}

		const result = pluginOptionsFromConfig(raw, "auto-resume.v2")
		expect(result).toEqual({})
	})

	it("handles non-object options", () => {
		const raw = {
			plugins: [{ package: "auto-resume.v2", options: "not an object" }],
		}

		const result = pluginOptionsFromConfig(raw, "auto-resume.v2")
		expect(result).toEqual({})
	})
})
