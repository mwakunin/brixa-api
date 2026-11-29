import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import env from "@/env";

import { s3Client } from "./object-storage";
import { newObjectKey, ObjectExistsError } from "./storage";
import { s3Storage } from "./storage-s3";

/**
 * The S3 driver against a real store, when `TEST_S3_*` name one: CI starts a
 * Garage for it (scripts/garage-test.sh), and so can anyone running the suite.
 * Skipped otherwise. The unit tests in storage-s3.test.ts run regardless.
 */
describe.runIf(env.TEST_S3_ENDPOINT)("s3 storage, against a real store", () => {
  const store = s3Storage(s3Client({
    endpoint: env.TEST_S3_ENDPOINT!,
    region: env.TEST_S3_REGION,
    accessKeyId: env.TEST_S3_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.TEST_S3_SECRET_ACCESS_KEY ?? "",
  }), env.TEST_S3_BUCKET);
  const key = () => newObjectKey(randomUUID(), "patients", randomUUID());

  it("keeps what was stored, signs a link that downloads it, and deletes it", async () => {
    const stored = key();
    const bytes = new Uint8Array([37, 80, 68, 70]);

    await store.put(stored, bytes, { contentType: "application/pdf" });
    expect(await store.get(stored)).toEqual(bytes);

    const link = await fetch(await store.createSignedUrl(stored, { expiresInSeconds: 60 }));
    expect(link.status).toBe(200);
    expect(new Uint8Array(await link.arrayBuffer())).toEqual(bytes);

    await store.delete(stored);
    expect(await store.get(stored)).toBeNull();
  });

  it("refuses a second write to the same key, and keeps the first", async () => {
    const stored = key();
    const first = new Uint8Array([1, 2, 3]);

    await store.put(stored, first, { contentType: "application/pdf" });
    await expect(store.put(stored, new Uint8Array([9]), { contentType: "application/pdf" })).rejects.toBeInstanceOf(ObjectExistsError);
    expect(await store.get(stored)).toEqual(first);

    await store.delete(stored);
  });

  it("answers null for a missing object, and deleting one is not an error", async () => {
    const missing = key();

    expect(await store.get(missing)).toBeNull();
    await expect(store.delete(missing)).resolves.toBeUndefined();
  });
});
