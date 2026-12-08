/**
 * Why a request was rejected (gap 32, after the second staff walkthrough):
 * one press, or `other` with a note, kept with the request and shown to
 * whoever asked. Waivers, credit notes and write-offs, their reversals,
 * refunds, payment reversals, price changes and stock adjustments.
 */

import type { RejectionReason } from "@/db/schema";

export type { RejectionReason };

/** Each reason the column takes, for a request's body. */
export const REJECTION_REASONS = ["not_justified", "wrong_amount_or_item", "talk_first", "other"] as const satisfies readonly RejectionReason[];

export interface Rejection {
  reason: RejectionReason;
  /** Needed for `other`; allowed with any. */
  note?: string | null;
}

const WORDS: Record<RejectionReason, string> = {
  not_justified: "not justified",
  wrong_amount_or_item: "wrong amount or item",
  talk_first: "talk to the approver first",
  other: "other",
};

/** The columns a rejection sets on its request. */
export function rejectionColumns(rejection: Rejection): { rejectionReason: RejectionReason; rejectionNote: string | null } {
  return { rejectionReason: rejection.reason, rejectionNote: rejection.note ?? null };
}

/** The rejection in words, for the audit log: "not justified", or the note for `other`. */
export function rejectionWords(rejection: Rejection): string {
  const words = WORDS[rejection.reason];
  if (!rejection.note)
    return words;
  return rejection.reason === "other" ? rejection.note : `${words}: ${rejection.note}`;
}
