import { afterEach, describe, expect, it, vi } from "vitest";

import { EnvSchema } from "./env";

/**
 * A complete production environment, as CI's smoke test runs it, with the
 * given connections. Complete, because the cross-field checks run only once
 * every field is valid: a partial one would pass them by never running them.
 */
function production(app: string, auth: string) {
  return {
    NODE_ENV: "production",
    LOG_LEVEL: "info",
    DATABASE_URL: "postgresql://hospital:owner-secret@db.example.test/hms",
    APP_DATABASE_URL: app,
    AUTH_DATABASE_URL: auth,
    REDIS_URL: "rediss://cache.example.test:6379",
    APP_URL: "https://app.example.test",
    TRUST_PROXY_HOPS: "1",
    BETTER_AUTH_SECRET: "a-production-secret-that-is-long-enough-32",
    BETTER_AUTH_URL: "https://api.example.test",
    RESEND_API_KEY: "re_x",
    RESEND_FROM_EMAIL: "noreply@example.test",
    STORAGE_DRIVER: "gcs",
    STORAGE_BUCKET: "hms-bucket",
    TASKS_QUEUE: "projects/hms/locations/africa-south1/queues/outbox",
    TASKS_INVOKER_EMAIL: "tasks-invoker@hms.iam.gserviceaccount.com",
    MPESA_ENV: "sandbox",
    CREDENTIALS_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  };
}

function issuesAt(input: Record<string, unknown>, key: string) {
  const result = EnvSchema.safeParse(input);
  return result.success ? [] : result.error.issues.filter(i => i.path[0] === key).map(i => i.message);
}

describe("a Redis or store address that is not a URL", () => {
  const valid = production("postgresql://hospital_app:s1@db.example.test/hms?sslmode=verify-full", "postgresql://hospital_auth:s2@db.example.test/hms?sslmode=verify-full");

  it("is reported at its field, not thrown by the checks that read its host", () => {
    expect(issuesAt({ ...valid, REDIS_URL: "not-a-url" }, "REDIS_URL")).toHaveLength(1);
    expect(issuesAt({ ...valid, STORAGE_DRIVER: "s3", STORAGE_S3_ENDPOINT: "not-a-url", STORAGE_S3_ACCESS_KEY_ID: "a", STORAGE_S3_SECRET_ACCESS_KEY: "b" }, "STORAGE_S3_ENDPOINT")).toHaveLength(1);
  });
});

const DEFAULT = "Must not use the development default password from db/roles.sql in production";
const REPEATED = "Must not repeat the user or password parameter: pg uses the last one";

describe("production database URLs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuse the default passwords db/roles.sql creates", () => {
    const input = production(
      "postgresql://hospital_app:hospital_app@db.example.test/hms",
      "postgresql://hospital_auth:hospital_auth@db.example.test/hms",
    );

    expect(issuesAt(input, "APP_DATABASE_URL")).toContain(DEFAULT);
    expect(issuesAt(input, "AUTH_DATABASE_URL")).toContain(DEFAULT);
  });

  it("refuse a default password given as a query parameter, which pg prefers", () => {
    const input = production(
      "postgresql://hospital_app:from-secret-manager-1@db.example.test/hms?password=hospital_app",
      "postgresql://db.example.test/hms?user=hospital_auth&password=hospital_auth",
    );

    expect(issuesAt(input, "APP_DATABASE_URL")).toContain(DEFAULT);
    expect(issuesAt(input, "AUTH_DATABASE_URL")).toContain(DEFAULT);
  });

  it("refuse a repeated user or password parameter, since pg takes the last one and the checks could read another", () => {
    const input = production(
      "postgresql://db.example.test/hms?user=hospital_app&password=from-secret-manager-1&password=hospital_app",
      "postgresql://db.example.test/hms?user=hospital_auth&user=hospital&password=from-secret-manager-2",
    );

    expect(issuesAt(input, "APP_DATABASE_URL")).toContain(REPEATED);
    expect(issuesAt(input, "AUTH_DATABASE_URL")).toContain(REPEATED);
    // And each check reads the value pg will use: the last.
    expect(issuesAt(input, "APP_DATABASE_URL")).toContain(DEFAULT);
    expect(issuesAt(input, "AUTH_DATABASE_URL")).toContainEqual(expect.stringContaining("Must connect as a different role from DATABASE_URL"));
  });

  it("accept passwords set out of band", () => {
    const input = production(
      "postgresql://hospital_app:from-secret-manager-1@db.example.test/hms",
      "postgresql://hospital_auth:from-secret-manager-2@db.example.test/hms",
    );
    // Three production checks read the process environment itself, to tell "set" from "defaulted".
    vi.stubEnv("MPESA_ENV", input.MPESA_ENV);
    vi.stubEnv("TRUST_PROXY_HOPS", input.TRUST_PROXY_HOPS);
    vi.stubEnv("APP_URL", input.APP_URL);

    // The whole configuration starts, not just "this one complaint is absent".
    const result = EnvSchema.safeParse(input);
    expect(result.error?.issues ?? []).toEqual([]);
    expect(result.success).toBe(true);
  });
});

/** A complete production environment that starts, its three process-read settings stubbed as `accept…` does. */
function startable(over: Record<string, unknown> = {}) {
  const input = {
    ...production(
      "postgresql://hospital_app:from-secret-manager-1@db.example.test/hms",
      "postgresql://hospital_auth:from-secret-manager-2@db.example.test/hms",
    ),
    ...over,
  };
  vi.stubEnv("MPESA_ENV", String(input.MPESA_ENV));
  vi.stubEnv("TRUST_PROXY_HOPS", String(input.TRUST_PROXY_HOPS));
  vi.stubEnv("APP_URL", String(input.APP_URL));
  return input;
}

function withoutTasks(input: Record<string, unknown>) {
  const { TASKS_QUEUE: _queue, TASKS_INVOKER_EMAIL: _invoker, ...rest } = input;
  return rest;
}

describe("production background jobs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("need Cloud Tasks with the Google driver, which is the default", () => {
    const input = withoutTasks(startable());

    expect(issuesAt(input, "TASKS_QUEUE")).toEqual(["Must be set when NODE_ENV is 'production' and JOBS_DRIVER is 'google'"]);
    expect(issuesAt(input, "TASKS_INVOKER_EMAIL")).toEqual(["Must be set when NODE_ENV is 'production' and JOBS_DRIVER is 'google'"]);
  });

  it("need no Cloud Tasks when this process runs them, on a server of its own", () => {
    const result = EnvSchema.safeParse(withoutTasks(startable({ JOBS_DRIVER: "local" })));

    expect(result.error?.issues ?? []).toEqual([]);
  });
});

describe("production storage on a server of its own (STORAGE_DRIVER=s3)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const s3 = {
    STORAGE_DRIVER: "s3",
    STORAGE_BUCKET: "brixa-files",
    STORAGE_S3_ENDPOINT: "http://127.0.0.1:3900",
    STORAGE_S3_ACCESS_KEY_ID: "GK0123456789abcdef01234567",
    STORAGE_S3_SECRET_ACCESS_KEY: "a-secret-from-the-env-file",
  };

  it("starts with a store on this machine, reached over plain HTTP", () => {
    const result = EnvSchema.safeParse(startable(s3));

    expect(result.error?.issues ?? []).toEqual([]);
  });

  it("needs the endpoint and the store's keys", () => {
    const { STORAGE_S3_ENDPOINT: _endpoint, STORAGE_S3_ACCESS_KEY_ID: _id, STORAGE_S3_SECRET_ACCESS_KEY: _secret, ...bare } = s3;
    const input = startable(bare);

    for (const key of ["STORAGE_S3_ENDPOINT", "STORAGE_S3_ACCESS_KEY_ID", "STORAGE_S3_SECRET_ACCESS_KEY"])
      expect(issuesAt(input, key)).toEqual(["Must be set when STORAGE_DRIVER is 's3'"]);
  });

  it("refuses a store on another machine reached without TLS", () => {
    expect(issuesAt(startable({ ...s3, STORAGE_S3_ENDPOINT: "http://files.example.test:3900" }), "STORAGE_S3_ENDPOINT"))
      .toEqual(["Must use HTTPS in production, unless the store is on this machine"]);
  });

  it("still refuses local files, which would be lost with the container", () => {
    expect(issuesAt(startable({ STORAGE_DRIVER: "local" }), "STORAGE_DRIVER")).toEqual(["Must be 'gcs' or 's3' in production"]);
  });
});

describe("production Redis", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("may be plain on this machine, where nothing crosses a network", () => {
    const result = EnvSchema.safeParse(startable({ REDIS_URL: "redis://127.0.0.1:6379" }));

    expect(result.error?.issues ?? []).toEqual([]);
  });

  it("must use TLS anywhere else", () => {
    expect(issuesAt(startable({ REDIS_URL: "redis://cache.example.test:6379" }), "REDIS_URL"))
      .toEqual(["Must use TLS (rediss://) in production, unless Redis is on this machine"]);
  });
});
