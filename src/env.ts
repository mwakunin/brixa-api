/* eslint-disable node/no-process-env */
import { config } from "dotenv";
import { expand } from "dotenv-expand";
import path from "node:path";
import { z } from "zod";

import { isLocalHostName } from "@/db/connection";

expand(config({
  path: path.resolve(
    process.cwd(),
    process.env.NODE_ENV === "test" ? ".env.test" : ".env",
  ),
  quiet: true,
}));

/** Credentials production cannot run without. */
const PRODUCTION_REQUIRED = [
  // Without mail, sign-up cannot prove an address belongs to the registrant.
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
] as const;

/**
 * `KEY=` in a .env file arrives as "", and means "not set", not a value: a
 * blank queue would fail its format check, and a blank directory would put
 * local files in the working directory.
 */
function unsetIfBlank<T extends z.ZodType>(schema: T) {
  return z.preprocess(value => (value === "" ? undefined : value), schema);
}

/**
 * A credential as `pg` will use it: a `?user=` or `?password=` parameter wins
 * over the user-info part, and of repeated parameters the last wins, as in
 * pg-connection-string. Undefined if the DSN isn't parseable.
 */
function credentialOf(dsn: string | undefined, name: "user" | "password"): string | undefined {
  if (!dsn)
    return undefined;
  try {
    const url = new URL(dsn);
    return url.searchParams.getAll(name).at(-1) || decodeURIComponent(name === "user" ? url.username : url.password) || undefined;
  }
  catch {
    return undefined;
  }
}

const parseRole = (dsn: string | undefined) => credentialOf(dsn, "user");
const parsePassword = (dsn: string | undefined) => credentialOf(dsn, "password");

/** True if the DSN repeats a `user` or `password` parameter. */
function repeatsCredential(dsn: string | undefined): boolean {
  if (!dsn)
    return false;
  try {
    const { searchParams } = new URL(dsn);
    return searchParams.getAll("user").length > 1 || searchParams.getAll("password").length > 1;
  }
  catch {
    return false;
  }
}

/**
 * A URL's host, or null for one that is not a URL: its own field has already
 * said so, and a cross-field check must not throw over it.
 */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  }
  catch {
    return null;
  }
}

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(9999),
  /**
   * The address to listen on: every interface when unset, as a container
   * needs. `127.0.0.1` on a server of its own, where the API shares the host's
   * network and only the reverse proxy may reach it (docs/deployment.md §6).
   */
  HOST: unsetIfBlank(z.string().optional()),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),

  // --- Data stores ---
  /**
   * The OWNER connection: migrations, the test harness, tenant bootstrap and
   * the superadmin plane. Exempt from row-level security, so nothing that
   * serves a tenant request may use it (CLAUDE.md rule 2).
   */
  DATABASE_URL: z.url(),
  /**
   * The unprivileged runtime connection (`hospital_app`, db/roles.sql).
   * Required to be a different role from DATABASE_URL: if both are the owner,
   * every policy still exists and none of them applies.
   */
  APP_DATABASE_URL: z.url(),
  /**
   * Better Auth's own connection (`hospital_auth`, db/roles.sql): the only
   * role that can read sessions and password hashes. A third role so the one
   * tenant handlers run as cannot reach them.
   */
  AUTH_DATABASE_URL: z.url(),
  TEST_DATABASE_URL: z.url().optional(),
  TEST_APP_DATABASE_URL: z.url().optional(),
  TEST_AUTH_DATABASE_URL: z.url().optional(),
  /**
   * An S3-compatible store for storage-s3.store.test.ts, such as the Garage
   * scripts/garage-test.sh starts. Unset, those tests are skipped.
   */
  TEST_S3_ENDPOINT: unsetIfBlank(z.url().optional()),
  TEST_S3_REGION: unsetIfBlank(z.string().default("garage")),
  TEST_S3_BUCKET: unsetIfBlank(z.string().default("brixa-test")),
  TEST_S3_ACCESS_KEY_ID: unsetIfBlank(z.string().optional()),
  TEST_S3_SECRET_ACCESS_KEY: unsetIfBlank(z.string().optional()),

  /** Rate-limit counters only: no patient data and no job queues (CLAUDE.md §7). */
  REDIS_URL: z.url(),

  // --- Auth (Better Auth) ---
  BETTER_AUTH_SECRET: z.string().min(32, "Must be at least 32 characters"),
  BETTER_AUTH_URL: z.url(),

  /**
   * The staff app's origin, which links in emails point at (an invitation's
   * accept page). Not the API's own URL.
   */
  APP_URL: z.url().default("http://localhost:3000"),

  /**
   * How many of your own proxies sit in front of the app. 0 means it is
   * exposed directly, so X-Forwarded-For is ignored: trusting it would let
   * anyone reset their own rate limit by rotating the header. Set to the real
   * hop count behind a load balancer; too high reintroduces the bypass.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  /**
   * Comma-separated addresses allowed to have written X-Forwarded-For. Needed
   * unless the network makes direct access to the app impossible.
   */
  TRUSTED_PROXY_IPS: z.string().optional(),

  // --- Email (Resend) ---
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),

  // --- SMS (Africa's Talking) ---
  /**
   * The platform's one account (ROADMAP.md P3, decided 2026-11-13). Left
   * unset, appointment reminders are skipped as they fall due, so the
   * credentials can come later.
   */
  AT_USERNAME: unsetIfBlank(z.string().optional()),
  AT_API_KEY: unsetIfBlank(z.string().optional()),
  /** Which Africa's Talking host messages go to. */
  AT_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  /** The account's sender for a facility without its own; unset for Africa's Talking's default. */
  AT_SENDER_ID: unsetIfBlank(z.string().regex(/^[A-Z0-9][A-Z0-9 ]{0,10}$/i, "At most 11 letters, digits or spaces").optional()),

  // --- File storage (CLAUDE.md §7) ---
  /**
   * `gcs` is Google Cloud Storage. `s3` is any S3-compatible store, such as
   * Garage on a server of its own (docs/deployment.md §6). Production uses
   * one of the two. `local` writes under STORAGE_LOCAL_DIR, for development
   * and tests only.
   */
  STORAGE_DRIVER: z.enum(["local", "gcs", "s3"]).default("local"),
  /**
   * One bucket per environment. Its location cannot change once created and
   * waits on the data-residency answer (SPEC.md §4), so it is configuration,
   * never code.
   */
  STORAGE_BUCKET: unsetIfBlank(z.string().optional()),
  STORAGE_LOCAL_DIR: unsetIfBlank(z.string().default(".storage")),
  /**
   * The S3-compatible store (`STORAGE_DRIVER=s3`), reached path-style:
   * `http://127.0.0.1:3900` for Garage on this machine. Plain HTTP only to
   * this machine in production.
   */
  STORAGE_S3_ENDPOINT: unsetIfBlank(z.url().optional()),
  /** The region the store signs for: Garage's is its `s3_region` setting. */
  STORAGE_S3_REGION: unsetIfBlank(z.string().default("us-east-1")),
  STORAGE_S3_ACCESS_KEY_ID: unsetIfBlank(z.string().optional()),
  STORAGE_S3_SECRET_ACCESS_KEY: unsetIfBlank(z.string().optional()),
  /**
   * Development only, with no mail provider: where each email that would have
   * been sent is kept as a file (lib/email.ts), for a person or brixa-web's
   * `pnpm flows` to follow its link.
   */
  DEV_MAIL_DIR: unsetIfBlank(z.string().default(".dev-mail")),

  // --- Background jobs (CLAUDE.md §7) ---
  /**
   * Who runs the outbox and the scheduled jobs. `google`: Cloud Tasks
   * nudges and Cloud Scheduler calls the internal routes, each with a
   * Google-signed token. `local`, on a server of its own (docs/deployment.md
   * §6): this process drains the outbox after each commit and sweeps it every
   * minute, the internal routes are not served at all, and the host's timers
   * run each scheduled job with `run-job <name>` (cli/run-job.ts).
   */
  JOBS_DRIVER: z.enum(["google", "local"]).default("google"),
  /**
   * `projects/P/locations/L/queues/Q`. When set, every commit that queues an
   * outbox job also creates a Cloud Task to drain it at once.
   */
  // Characters Cloud Tasks accepts in each part, so a typo stops startup
  // rather than failing every task: a queue id is letters, digits, hyphens.
  TASKS_QUEUE: unsetIfBlank(z.string().regex(
    /^projects\/[a-z0-9.:-]+\/locations\/[a-z0-9-]+\/queues\/[A-Za-z0-9-]{1,100}$/,
    "projects/P/locations/L/queues/Q, the queue id letters, digits and hyphens only",
  ).optional()),
  /**
   * The service account Cloud Tasks and Cloud Scheduler sign their identity
   * tokens as: the only caller the internal routes accept.
   */
  TASKS_INVOKER_EMAIL: unsetIfBlank(z.email().optional()),

  // --- M-Pesa (Daraja) ---
  /** Which Daraja host every facility's calls go to. */
  MPESA_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  /**
   * Comma-separated addresses Safaricom calls back from. Advisory only: an
   * unlisted source is logged, never refused, since the list changes and
   * nothing is signed. The token in the callback path is the control.
   */
  MPESA_CALLBACK_ALLOWED_IPS: unsetIfBlank(z.string().optional()),
  /**
   * Base64 of 32 random bytes: encrypts each facility's Daraja credentials
   * at rest (AES-256-GCM). Without it, M-Pesa cannot be set up.
   */
  CREDENTIALS_ENCRYPTION_KEY: unsetIfBlank(z.string().regex(/^[A-Z0-9+/]{43}=$/i, "Must be base64 of 32 random bytes (44 characters)").optional()),
})
  .superRefine((input, ctx) => {
    if (input.NODE_ENV === "production") {
      for (const key of PRODUCTION_REQUIRED) {
        if (!input[key]) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Must be set when NODE_ENV is 'production'",
          });
        }
      }

      /*
       * Must be stated, never defaulted, in production. Behind Cloud Run every
       * request reaches the app from Google's front end, so with the default
       * of 0 every caller shares one address: one person's eleven sign-in
       * attempts would lock every member of staff out.
       */
      // Defaulting to the sandbox would send live facilities' prompts to Safaricom's test host.
      if (process.env.MPESA_ENV === undefined)
        ctx.addIssue({ code: "custom", path: ["MPESA_ENV"], message: "Must be set explicitly in production: sandbox or production" });
      // Without it no facility can set up M-Pesa, and the admin would learn so from a 500.
      if (!input.CREDENTIALS_ENCRYPTION_KEY)
        ctx.addIssue({ code: "custom", path: ["CREDENTIALS_ENCRYPTION_KEY"], message: "Must be set when NODE_ENV is 'production'" });
      if (process.env.TRUST_PROXY_HOPS === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["TRUST_PROXY_HOPS"],
          message:
            "Must be set explicitly in production: the number of your own "
            + "proxies in front of the app (1 behind Cloud Run alone)",
        });
      }

      // The default points at a developer's machine, so an invitation sent
      // from production would carry a link nobody can open.
      if (!process.env.APP_URL || !input.APP_URL.startsWith("https://")) {
        ctx.addIssue({
          code: "custom",
          path: ["APP_URL"],
          message: "Must be set to the staff app's HTTPS origin in production",
        });
      }

      // Encryption in transit (docs/certification/encryption.md). Cloud
      // Tasks also calls this URL, carrying an identity token.
      if (!input.BETTER_AUTH_URL.startsWith("https://")) {
        ctx.addIssue({ code: "custom", path: ["BETTER_AUTH_URL"], message: "Must be the API's HTTPS URL in production" });
      }
      // Plain only to this machine, where nothing crosses a network (docs/deployment.md §6).
      const redisHost = hostOf(input.REDIS_URL);
      if (redisHost !== null && !input.REDIS_URL.startsWith("rediss://") && !isLocalHostName(redisHost)) {
        ctx.addIssue({ code: "custom", path: ["REDIS_URL"], message: "Must use TLS (rediss://) in production, unless Redis is on this machine" });
      }

      // Local files would vanish with the container, and would be served by
      // a route that exists for development only.
      if (input.STORAGE_DRIVER === "local") {
        ctx.addIssue({ code: "custom", path: ["STORAGE_DRIVER"], message: "Must be 'gcs' or 's3' in production" });
      }

      const storeHost = input.STORAGE_S3_ENDPOINT ? hostOf(input.STORAGE_S3_ENDPOINT) : null;
      if (storeHost !== null && !input.STORAGE_S3_ENDPOINT!.startsWith("https://") && !isLocalHostName(storeHost)) {
        ctx.addIssue({ code: "custom", path: ["STORAGE_S3_ENDPOINT"], message: "Must use HTTPS in production, unless the store is on this machine" });
      }

      // Without these the outbox is never drained in production, unless this process drains it.
      if (input.JOBS_DRIVER === "google") {
        for (const key of ["TASKS_QUEUE", "TASKS_INVOKER_EMAIL"] as const) {
          if (!input[key])
            ctx.addIssue({ code: "custom", path: [key], message: "Must be set when NODE_ENV is 'production' and JOBS_DRIVER is 'google'" });
        }
      }
    }

    if (input.STORAGE_DRIVER !== "local" && !input.STORAGE_BUCKET) {
      ctx.addIssue({ code: "custom", path: ["STORAGE_BUCKET"], message: `Must be set when STORAGE_DRIVER is '${input.STORAGE_DRIVER}'` });
    }

    if (input.STORAGE_DRIVER === "s3") {
      for (const key of ["STORAGE_S3_ENDPOINT", "STORAGE_S3_ACCESS_KEY_ID", "STORAGE_S3_SECRET_ACCESS_KEY"] as const) {
        if (!input[key])
          ctx.addIssue({ code: "custom", path: [key], message: "Must be set when STORAGE_DRIVER is 's3'" });
      }
    }

    // A queue whose tasks carry no identity token would be refused by the
    // internal routes on every call.
    if (input.TASKS_QUEUE && !input.TASKS_INVOKER_EMAIL) {
      ctx.addIssue({ code: "custom", path: ["TASKS_INVOKER_EMAIL"], message: "Must be set when TASKS_QUEUE is" });
    }

    // Half a pair silently disables the feature, which is exactly the failure
    // worth catching locally too.
    if (Boolean(input.RESEND_API_KEY) !== Boolean(input.RESEND_FROM_EMAIL)) {
      ctx.addIssue({
        code: "custom",
        path: ["RESEND_FROM_EMAIL"],
        message: "Set both RESEND_API_KEY and RESEND_FROM_EMAIL, or neither",
      });
    }

    if (Boolean(input.AT_USERNAME) !== Boolean(input.AT_API_KEY)) {
      ctx.addIssue({
        code: "custom",
        path: ["AT_API_KEY"],
        message: "Set both AT_USERNAME and AT_API_KEY, or neither",
      });
    }

    // A stray `pnpm test` must never truncate the development database.
    for (const key of ["TEST_DATABASE_URL", "TEST_APP_DATABASE_URL", "TEST_AUTH_DATABASE_URL"] as const) {
      if (input.NODE_ENV === "test" && !input[key]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Must be set when NODE_ENV is 'test'",
        });
      }
    }

    /*
     * The three connections must be three different roles, and each must name
     * its role. A DSN without a username falls back to PGUSER or the OS user,
     * so two such DSNs would silently be the same role with nothing to compare.
     *
     *   app = owner   the owner bypasses RLS: tenant isolation is gone
     *   auth = owner  Better Auth could read every tenant table
     *   auth = app    tenant handlers could read session tokens again
     */
    // Each check below reads the value pg uses, but a DSN that says two things
    // is refused outright rather than trusted to be read the same way everywhere.
    for (const key of ["DATABASE_URL", "APP_DATABASE_URL", "AUTH_DATABASE_URL"] as const) {
      if (repeatsCredential(input[key]))
        ctx.addIssue({ code: "custom", path: [key], message: "Must not repeat the user or password parameter: pg uses the last one" });
    }

    const roles = [
      ["DATABASE_URL", parseRole(input.DATABASE_URL)],
      ["APP_DATABASE_URL", parseRole(input.APP_DATABASE_URL)],
      ["AUTH_DATABASE_URL", parseRole(input.AUTH_DATABASE_URL)],
    ] as const;

    for (const [key, role] of roles) {
      if (!role) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Must name its role explicitly (postgresql://ROLE:password@host/db)",
        });
      }
    }

    for (const [index, [key, role]] of roles.entries()) {
      const earlier = roles.slice(0, index).find(([, other]) => role && other === role);
      if (earlier) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message:
            `Must connect as a different role from ${earlier[0]} (both are '${role}'). `
            + "Each connection's role is what separates the owner, tenant "
            + "requests and Better Auth from one another. See db/roles.sql.",
        });
      }
    }

    // db/roles.sql creates each restricted role with its own name as its
    // password, which is public in this repository. Production sets real ones
    // out of band; a missed ALTER ROLE must stop the boot, not ship.
    if (input.NODE_ENV === "production") {
      for (const key of ["APP_DATABASE_URL", "AUTH_DATABASE_URL"] as const) {
        const role = parseRole(input[key]);
        if (role && parsePassword(input[key]) === role) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Must not use the development default password from db/roles.sql in production",
          });
        }
      }
    }
  })
  .transform(input => ({
    ...input,
    // Downstream code reads DATABASE_URL / APP_DATABASE_URL / AUTH_DATABASE_URL
    // only; in test they resolve to the disposable test database.
    DATABASE_URL: input.NODE_ENV === "test" && input.TEST_DATABASE_URL
      ? input.TEST_DATABASE_URL
      : input.DATABASE_URL,
    APP_DATABASE_URL: input.NODE_ENV === "test" && input.TEST_APP_DATABASE_URL
      ? input.TEST_APP_DATABASE_URL
      : input.APP_DATABASE_URL,
    AUTH_DATABASE_URL: input.NODE_ENV === "test" && input.TEST_AUTH_DATABASE_URL
      ? input.TEST_AUTH_DATABASE_URL
      : input.AUTH_DATABASE_URL,
  }));

export type env = z.infer<typeof EnvSchema>;

// eslint-disable-next-line ts/no-redeclare
const { data: env, error } = EnvSchema.safeParse(process.env);

if (error) {
  console.error("❌ Invalid env:");
  console.error(JSON.stringify(z.flattenError(error).fieldErrors, null, 2));
  process.exit(1);
}

export default env!;
