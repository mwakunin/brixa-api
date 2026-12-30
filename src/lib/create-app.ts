import type { MiddlewareHandler, Schema } from "hono";
import type { MergeSchemaPath } from "hono/types";

import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { notFound, serveEmojiFavicon } from "stoker/middlewares";
import { defaultHook } from "stoker/openapi";

import { answerNoSoonerThan } from "@/middlewares/answer-time";
import { endPasswordOnlySessions, staffAuthRoutesOnly, withSession } from "@/middlewares/auth";
import { limitBodySize } from "@/middlewares/body-size";
import { pinoLogger } from "@/middlewares/pino-logger";
import { jsonBodiesOnly, rateLimits } from "@/middlewares/rate-limit";
import { signInLock } from "@/middlewares/sign-in-lock";

import type { AppBindings, AppOpenAPI, TenantBindings, TenantOpenAPI } from "./types";

import { appOrigin, auth, markCodeCheck, markSignInStart, oneTwoFactorChangeAtATime, RESET_REQUEST_ANSWER_MS } from "./auth";
import { FACILITY_HEADER, IDEMPOTENCY_HEADER } from "./constants";
import { onError } from "./on-error";
import { rememberCaller } from "./sign-in-log";

export function createRouter(): AppOpenAPI {
  return new OpenAPIHono<AppBindings>({
    strict: false,
    defaultHook,
  });
}

/**
 * A router for routes that act inside one facility.
 *
 * Differs from `createRouter` only in its bindings, and that is the point:
 * `c.var.db` exists on this type and not the other, so a tenant route reaching
 * for a module-level connection is a type error. Mount these behind
 * `withFacility`.
 */
export function createTenantRouter(): TenantOpenAPI {
  return new OpenAPIHono<TenantBindings>({
    strict: false,
    defaultHook,
  });
}

/**
 * Cross-origin access for the staff app, and only for it.
 *
 * The app (APP_URL) calls this API from its own origin with the session
 * cookie, so the browser needs credentialed CORS naming that exact origin. A
 * request from any other origin gets no CORS headers, and its browser refuses
 * to hand it the response. Registered ahead of everything but the hardened
 * headers, so a preflight is answered before the rate limiter or
 * `withFacility` sees it. If the API is later served from
 * the app's own origin through a proxy, this simply never fires.
 */
export function staffAppCors(): MiddlewareHandler {
  return cors({
    origin: origin => (origin === appOrigin ? origin : null),
    credentials: true,
    allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    allowHeaders: ["content-type", FACILITY_HEADER, IDEMPOTENCY_HEADER],
    // Idempotent-Replayed: a write answered from its first time (middlewares/tenant.ts).
    // Date: this API's time, for a desk whose own clock may be wrong.
    exposeHeaders: ["retry-after", "idempotent-replayed", "date"],
    maxAge: 600,
  });
}

/**
 * Response headers that harden every answer. HSTS is the one encryption in
 * transit rests on (docs/certification/encryption.md): once a browser has
 * seen it, it will not speak plain HTTP to this API again. Resources may be
 * read by the staff app's site, not only this origin, since the app opens a
 * document's PDF from its own pages.
 */
export function hardenedHeaders(): MiddlewareHandler {
  return secureHeaders({
    strictTransportSecurity: "max-age=31536000; includeSubDomains",
    crossOriginResourcePolicy: "same-site",
  });
}

export default function createApp(): AppOpenAPI {
  const app = createRouter();
  // Headers first: a CORS preflight is answered by `staffAppCors` without
  // reaching anything registered after it, and it must carry them too.
  app.use(hardenedHeaders())
    .use(staffAppCors())
    .use(requestId())
    .use(serveEmojiFavicon("🏥"))
    .use(pinoLogger())
    // After CORS, so the staff app can read the refusal, and before anything reads a body.
    .use(limitBodySize)
    // Where each request came from, for the sign-in log (lib/sign-in-log.ts).
    .use(rememberCaller);

  // Better Auth owns everything under /api/auth, of which only the routes
  // staff sign in with are open (middlewares/auth.ts). Mounted before
  // withSession so the handler manages its own cookies. The POSTs
  // (sign-in, password flows) are tightly limited by address: they are the brute-force and enumeration
  // targets. Sign-in also counts per account named: tightly from each
  // address, so an attacker's guesses cannot lock the owner out, and loosely
  // from anywhere, so a guess spread across many addresses is still capped.
  // The per-address limit runs first, so a refused attempt never counts
  // against the account's shared budget. Five wrong passwords in a row then
  // lock the account from that address for 15 minutes
  // (middlewares/sign-in-lock.ts). A sign-in then notes when it began, so it
  // is refused a session if the password changed while it ran, short of a
  // remaining instant (lib/auth.ts). A request for a reset link takes a
  // fixed time to answer, so the wait does not tell an address with an
  // account from one without; the limit runs first, because a refusal says
  // nothing about the address and is answered at once. Two-step sign-in has
  // its own, looser limit: guessing a code is capped by the plugin (five
  // tries a challenge, then the account locks), and each challenge costs a
  // right password, so the address limit only stops a flood, and lets a
  // hospital's shift change through one shared connection. A code, too,
  // notes the password behind it, checked again when its session is made.
  // Signing out has its own limit too, so a busy minute of sign-ins never
  // keeps someone from leaving a shared computer.
  // The GETs only stop a flood: a staff app checks its session constantly.
  // After its limit, and before Better Auth sees it, each request has a
  // session made by the password alone, for someone who has an
  // authenticator, ended, so no auth route acts on it (middlewares/auth.ts);
  // a request the limiter refuses never has its session looked up. Changes
  // to one person's two-step sign-in run one at a time (lib/auth.ts).
  // Their bodies are JSON or nothing: the account keys read JSON alone (middlewares/rate-limit.ts).
  app.use("/api/auth/*", staffAuthRoutesOnly);
  app.post("/api/auth/*", jsonBodiesOnly);
  app.post("/api/auth/sign-in/email", rateLimits.signInAccountFromAddress(), rateLimits.signInAccount(), signInLock(), markSignInStart);
  app.post("/api/auth/request-password-reset", rateLimits.auth(), endPasswordOnlySessions, answerNoSoonerThan(RESET_REQUEST_ANSWER_MS), c => auth.handler(c.req.raw));
  app.on("POST", ["/api/auth/two-factor/verify-totp", "/api/auth/two-factor/verify-backup-code"], markCodeCheck);
  app.post("/api/auth/two-factor/*", rateLimits.twoFactor(), endPasswordOnlySessions, oneTwoFactorChangeAtATime, c => auth.handler(c.req.raw));
  app.post("/api/auth/sign-out", rateLimits.signOut(), endPasswordOnlySessions, c => auth.handler(c.req.raw));
  app.post("/api/auth/*", rateLimits.auth(), endPasswordOnlySessions, c => auth.handler(c.req.raw));
  app.get("/api/auth/*", rateLimits.authRead(), endPasswordOnlySessions, c => auth.handler(c.req.raw));

  // Resolves the session onto every request; routes opt into requiring it.
  app.use(withSession);

  app.notFound(notFound);
  app.onError(onError);
  return app;
}

export function createTestApp<S extends Schema>(router: AppOpenAPI<S>): AppOpenAPI<MergeSchemaPath<S, "/">> {
  return createApp().route("/", router);
}
