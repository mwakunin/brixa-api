import type { ErrorHandler } from "hono";

import { HTTPException } from "hono/http-exception";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppBindings } from "./types";

import { PG_ERRORS, pgErrorCode } from "./db-errors";
import { summarizeError } from "./error-summary";

/** Ended by Postgres for meeting another transaction: nothing was kept, and sending it again works. */
const MET_ANOTHER = new Set<string | undefined>([PG_ERRORS.DEADLOCK_DETECTED, PG_ERRORS.SERIALIZATION_FAILURE]);

/**
 * The last word on an unhandled error, replacing stoker's `onError`.
 *
 * Stoker returns `err.message` to the caller in every environment and the
 * stack outside production. A database error's message carries its SQL and
 * its parameters, so that would hand a caller whatever values the query held,
 * patient data included (rule 10). This returns a fixed message and the
 * request id; the log gets a summary with no parameters in it.
 *
 * An `HTTPException` is a deliberate refusal with a message written for the
 * caller, so it keeps its own status and message.
 *
 * A write ended by a deadlock or a serialization failure kept nothing, its
 * Idempotency-Key claim included, since it went with the transaction. So it is
 * answered 503 `try_again` with `Retry-After`, and the screen sends it again
 * with the same key.
 */
export const onError: ErrorHandler<AppBindings> = (err, c) => {
  if (err instanceof HTTPException)
    return err.getResponse();

  if (MET_ANOTHER.has(pgErrorCode(err))) {
    c.var.logger?.warn({ err: summarizeError(err) }, "Met another transaction; asked to try again");
    return c.json(
      { message: "Someone else was changing the same records. Nothing was saved: try again.", code: "try_again" },
      HttpStatusCodes.SERVICE_UNAVAILABLE,
      { "Retry-After": "1" },
    );
  }

  c.var.logger?.error({ err: summarizeError(err) }, "Unhandled error");

  return c.json(
    {
      message: HttpStatusPhrases.INTERNAL_SERVER_ERROR,
      requestId: c.get("requestId"),
    },
    HttpStatusCodes.INTERNAL_SERVER_ERROR,
  );
};
