import { z } from "@hono/zod-openapi";

import { REJECTION_REASONS } from "./rejections";

/**
 * One line of text, for every one-line field: no control or invisible
 * character (`\p{C}`), and no line or paragraph separator (U+2028, U+2029),
 * which break a line as a newline does though they are not in `\p{C}`.
 */
export const ONE_LINE = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

/**
 * Text that ends up in an email from our domain.
 *
 * An invitation names its recipient and its facility, so whoever writes those
 * fields writes part of a genuine, platform-sent message carrying a real link.
 * One short line (`ONE_LINE`: no newlines or line separators, zero-width
 * joiners or direction overrides) keeps it a name rather than a paragraph of
 * someone else's text.
 */
function displayText(max: number) {
  return z.string().trim().min(2).max(max).regex(ONE_LINE, "One line, without control characters");
}

/** A person's name as staff will see it. */
export const personNameSchema = displayText(100);

/** A facility's name, which also heads every invitation it sends. */
export const facilityNameSchema = displayText(200);

/** Why a request is rejected (gap 32): one press, or `other` with a note. Every reject takes it. */
export const rejectBodySchema = z.strictObject({
  reason: z.enum(REJECTION_REASONS),
  /** Needed for `other`; allowed with any. */
  note: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line").optional(),
}).refine(b => b.reason !== "other" || b.note !== undefined, { message: "Say why, for other", path: ["note"] });

/** What a request's lists say of its rejection: null unless it was rejected. */
export const rejectionSchema = {
  rejectionReason: z.enum(REJECTION_REASONS).nullable(),
  rejectionNote: z.string().nullable(),
};

/** A sensitive category (rule 27): `lib/sensitivity.ts`. */
export const sensitiveCategorySchema = z.enum(["hiv", "mental_health", "gbv", "reproductive_health"]);

/**
 * The records a list withheld because the reader may not see them (rule 27):
 * that each exists, and when, never its category or content. Breaking the
 * glass on the patient shows them.
 */
export const restrictedSchema = z.array(z.object({ recordedAt: z.string() }));

export function restrictedJson(restricted: readonly { recordedAt: Date }[]): { recordedAt: string }[] {
  return restricted.map(r => ({ recordedAt: r.recordedAt.toISOString() }));
}
