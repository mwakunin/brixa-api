import { beforeEach, describe, expect, it } from "vitest";

import app from "@/app";
import { appOrigin } from "@/lib/auth";
import { nextIp, resetDb } from "@/test/helpers";
import { call, hospital } from "@/test/hospital";

import { bodyLimitFor } from "./body-size";

const KB = 1024;

/** A request as a browser or a proxy sends it: with its length said, or in pieces with none. */
function send(path: string, bytes: number, { length = true, headers = {} as Record<string, string> } = {}) {
  const pulled = { any: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled.any = true;
      controller.enqueue(new TextEncoder().encode("x".repeat(bytes)));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const answer = app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "origin": appOrigin, "x-forwarded-for": nextIp(), ...(length ? { "content-length": String(bytes) } : {}), ...headers },
    body,
    duplex: "half",
  } as RequestInit);
  return { answer, pulled };
}

describe("a request too large for its route", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it.each(["/api/auth/sign-in/email", "/invitations/accept", "/webhooks/mpesa/some-token/confirmation"])("is refused at %s, signed out, without being read", async (path) => {
    const { answer, pulled } = send(path, 64 * KB + 1);
    const res = await answer;

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ message: "That is too large to send.", code: "too_large" });
    // The staff app may read the refusal, as any other.
    expect(res.headers.get("access-control-allow-origin")).toBe(appOrigin);
    expect(pulled.any).toBe(false);
  });

  it("is refused past the smallest limit when it does not say its length, whatever the route", async () => {
    expect((await send("/patients/import", 64 * KB + 1, { length: false }).answer).status).toBe(413);
    // Within it, the route answers: nobody is signed in.
    expect((await send("/patients/import", KB, { length: false }).answer).status).toBe(401);
  });

  it("is not read for a file from someone not signed in, however small the file", async () => {
    const { answer, pulled } = send("/patients/import", 5 * KB * KB);

    expect((await answer).status).toBe(401);
    expect(pulled.any).toBe(false);
  });

  it("still lets through the longest patient sheet", async () => {
    const h = await hospital();
    const header = "name,sex,age,seen_on,phone,op_number,residence\n";
    const res = await call("POST", "/patients/import/preview", h.facility.id, h.admin, { csv: header + "x".repeat(3_000_000 - header.length) });

    // Read and judged as a sheet: its one row is wrong, not its size.
    expect(res.status).toBe(200);
    const { rows } = await res.json() as { rows: { problems: string[] }[] };
    expect(rows).toHaveLength(1);
    expect(rows[0]?.problems).not.toEqual([]);
  });
});

describe("the limit of each route", () => {
  interface Schema { type?: string; maxLength?: number; properties?: Record<string, Schema>; $ref?: string }

  it("fits the longest text its own description allows", async () => {
    const doc = await (await app.request("/doc")).json() as {
      paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: Schema }> } }>>;
    };
    const files = Object.entries(doc.paths).flatMap(([path, operations]) => Object.values(operations).flatMap((operation) => {
      const longest = Object.values(operation.requestBody?.content["application/json"]?.schema.properties ?? {}).map(p => p.maxLength ?? 0);
      return Math.max(0, ...longest) > 64 * KB ? [{ path, longest: Math.max(...longest) }] : [];
    }));

    // The two pictures' routes, and three sheets with their previews.
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(files.filter(f => bodyLimitFor(f.path) < f.longest * 1.2)).toEqual([]);
  });

  it("is small for whatever takes no file", () => {
    expect(bodyLimitFor("/patients")).toBe(KB * KB);
    expect(bodyLimitFor("/facility/images/logo/sample/more")).toBe(KB * KB);
    expect(bodyLimitFor("/api/auth/patients/import")).toBe(64 * KB);
  });
});
