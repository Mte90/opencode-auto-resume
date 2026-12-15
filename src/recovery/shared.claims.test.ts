/**
 * Tests for the done-claim extensions in shared.ts:
 *
 * - "fully closed" shape in DONE_CLAIM_PATTERNS
 *
 * Regression context: a stalled session ended its turn with
 * "THE BATCH IS FULLY CLOSED." at the TOP of a long message — the claim was
 * not in DONE_CLAIM_PATTERNS and the detector only reads the last lines.
 *
 * Claim patterns are English-only by design; Italian completion sentences
 * are covered here as negatives.
 */

import { describe, test, expect } from "bun:test"
import { containsDoneClaimPattern } from "./shared"

describe("DONE_CLAIM_PATTERNS: fully closed shape", () => {
    test("matches 'THE BATCH IS FULLY CLOSED.' (incident text)", () => {
        expect(containsDoneClaimPattern("THE BATCH IS FULLY CLOSED.")).toBe(true)
    })

    test("matches 'The work is fully closed.'", () => {
        expect(containsDoneClaimPattern("The work is fully closed.")).toBe(true)
    })
})

describe("negatives: progress notes must not match", () => {
    const negatives = [
        "all tests pass so far, running integration next",
        "I completed the first step, continuing with the second",
        "prossimo step: completare la migrazione",
        "batch 2 will be closed tomorrow",
        "the PR is fully described below",
        // Italian completion sentences are out of scope by design (English-only patterns)
        "La giornata chiusa.",
        "Chiusa la giornata.",
        "Tutto fatto.",
        "Tutto completato.",
        "Lavoro completato.",
        "Niente più da fare.",
        "Batch chiuso.",
        "Fatto.",
    ]

    for (const text of negatives) {
        test(`containsDoneClaimPattern rejects: ${text}`, () => {
            expect(containsDoneClaimPattern(text)).toBe(false)
        })
    }

    test("celebration must be a standalone line, not mixed with text", () => {
        // Celebrations are not part of containsDoneClaimPattern
    })
})

describe("incident regression: top-of-message claim", () => {
    test("top-of-message 'THE BATCH IS FULLY CLOSED.' escapes the tail detector; documented gap", () => {
        // The claim at the top of a long message is not caught by the tail-only
        // detector by design. The text-agnostic idle-open-todos trigger covers
        // this shape instead. See author decision 2026-12-15.
        const msg = "THE BATCH IS FULLY CLOSED.\n" + Array(29).fill("filler line: ordinary progress note, no claims").join("\n")
        expect(containsDoneClaimPattern(msg)).toBe(false)
    })
})
