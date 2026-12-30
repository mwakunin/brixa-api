import type { MiddlewareHandler } from "hono";

import { bodyLimit } from "hono/body-limit";
import * as HttpStatusCodes from "stoker/http-status-codes";

const KB = 1024;
const MB = 1024 * KB;

/** Routes anyone can reach without signing in: a sign-in, an accepted invitation, an M-Pesa callback. None carries more than a few lines. */
const SIGNED_OUT = /^\/(?:api\/auth|invitations|webhooks)\//;
const SIGNED_OUT_MAX = 64 * KB;

/** Routes that carry a file: a logo or letterhead (5 MB, 7 in base64), or a sheet of up to 3 million characters. */
const FILES = /^\/(?:facility\/images\/[^/]+(?:\/sample)?|(?:patients|stock-items)\/import(?:\/preview)?|stores\/[^/]+\/opening-stock(?:\/preview)?)\/?$/;
const FILES_MAX = 10 * MB;

const REST_MAX = MB;

/** The most bytes a request to `path` may carry. */
export function bodyLimitFor(path: string): number {
  if (SIGNED_OUT.test(path))
    return SIGNED_OUT_MAX;
  return FILES.test(path) ? FILES_MAX : REST_MAX;
}

/**
 * Refuses a request whose body is larger than its route can need (413),
 * before anything reads it. Without a limit, a few huge requests from
 * someone not signed in could take all of a small server's memory.
 *
 * A body that says its length is judged by it and stays unread, so a file
 * is read only once its route knows who sent it. One that does not (chunked)
 * has to be read here to be measured, so it gets the smallest limit: a
 * browser always says the length of what this API takes. The reverse proxy
 * has a limit of its own, the largest here (deploy/vm/Caddyfile).
 */
export const limitBodySize: MiddlewareHandler = async (c, next) => {
  const saysLength = c.req.header("content-length") !== undefined && c.req.header("transfer-encoding") === undefined;
  return bodyLimit({
    maxSize: saysLength ? bodyLimitFor(c.req.path) : SIGNED_OUT_MAX,
    onError: ctx => ctx.json({ message: "That is too large to send.", code: "too_large" }, HttpStatusCodes.REQUEST_TOO_LONG),
  })(c, next);
};
