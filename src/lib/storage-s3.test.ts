import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { newObjectKey, ObjectExistsError } from "./storage";
import { s3Storage } from "./storage-s3";

/**
 * The store cannot be reached from a unit test, so these check that each call
 * asks for what it must, and that errors map to what the interface promises.
 * `storage-s3.store.test.ts` runs the same driver against a real store.
 */
const KEY = newObjectKey(randomUUID(), "patients", randomUUID());
const BUCKET = "brixa-test";

/** An error as the AWS SDK throws one: a name and the HTTP status in `$metadata`. */
function sdkError(name: string, status: number) {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
}

function storeWith(send: (command: unknown) => Promise<unknown>) {
  const client = { send: vi.fn(send) };
  const presign = vi.fn(async () => "https://files.example.test/signed");
  return { s3: s3Storage(client, BUCKET, presign), client, presign };
}

describe("s3 storage", () => {
  /** A store where nothing is under the key yet: the check answers 404, the write succeeds. */
  async function emptyStore(command: unknown) {
    if (command instanceof HeadObjectCommand)
      throw sdkError("NotFound", 404);
    return {};
  }

  it("writes only where nothing exists yet, and keeps the object out of caches", async () => {
    const { s3, client } = storeWith(emptyStore);

    await s3.put(KEY, new Uint8Array([1, 2]), { contentType: "application/pdf" });

    const [check] = client.send.mock.calls[0];
    expect(check).toBeInstanceOf(HeadObjectCommand);
    expect((check as HeadObjectCommand).input).toEqual({ Bucket: BUCKET, Key: KEY });
    const [command] = client.send.mock.calls[1];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect((command as PutObjectCommand).input).toMatchObject({
      Bucket: BUCKET,
      Key: KEY,
      ContentType: "application/pdf",
      CacheControl: "private, no-store",
      IfNoneMatch: "*",
    });
  });

  it("refuses a key already taken without writing, for a store that ignores If-None-Match", async () => {
    const { s3, client } = storeWith(async () => ({}));

    await expect(s3.put(KEY, new Uint8Array([1]), { contentType: "application/pdf" })).rejects.toBeInstanceOf(ObjectExistsError);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(client.send.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);
  });

  it("reports an object written meanwhile as existing, where the store checks", async () => {
    const { s3 } = storeWith(async (command) => {
      await emptyStore(command);
      throw sdkError("PreconditionFailed", 412);
    });

    await expect(s3.put(KEY, new Uint8Array([1]), { contentType: "application/pdf" })).rejects.toBeInstanceOf(ObjectExistsError);
  });

  it("passes on a failed check, and writes nothing", async () => {
    const { s3, client } = storeWith(async () => {
      throw sdkError("AccessDenied", 403);
    });

    await expect(s3.put(KEY, new Uint8Array([1]), { contentType: "application/pdf" })).rejects.toMatchObject({ name: "AccessDenied" });
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it("answers the bytes stored, null for a missing object, and passes on any other failure", async () => {
    const bytes = new Uint8Array([7, 8, 9]);
    const { s3: found } = storeWith(async () => ({ Body: { transformToByteArray: async () => bytes } }));
    expect(await found.get(KEY)).toEqual(bytes);

    const { s3: missing } = storeWith(async () => {
      throw sdkError("NoSuchKey", 404);
    });
    expect(await missing.get(KEY)).toBeNull();

    const { s3: broken } = storeWith(async () => {
      throw sdkError("InternalError", 500);
    });
    await expect(broken.get(KEY)).rejects.toThrow("InternalError");
  });

  it("signs a read URL that expires within minutes", async () => {
    const { s3, client, presign } = storeWith(async () => ({}));

    expect(await s3.createSignedUrl(KEY, { expiresInSeconds: 120 })).toBe("https://files.example.test/signed");

    const [signer, command, options] = presign.mock.calls[0] as unknown as [unknown, GetObjectCommand, { expiresIn: number }];
    expect(signer).toBe(client);
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
    expect(options).toEqual({ expiresIn: 120 });
    await expect(s3.createSignedUrl(KEY, { expiresInSeconds: 3_600 })).rejects.toThrow(RangeError);
  });

  it("deletes without minding a missing object", async () => {
    const { s3, client } = storeWith(async () => {
      throw sdkError("NoSuchKey", 404);
    });

    await expect(s3.delete(KEY)).resolves.toBeUndefined();
    expect(client.send.mock.calls[0][0]).toBeInstanceOf(DeleteObjectCommand);
  });

  it("refuses a key this system could not have made, before calling the store", async () => {
    const { s3, client } = storeWith(async () => ({}));

    await expect(s3.put("../elsewhere", new Uint8Array([1]), { contentType: "text/plain" })).rejects.toThrow();
    await expect(s3.get("tenants/not-an-id/patients/x")).rejects.toThrow();
    expect(client.send).not.toHaveBeenCalled();
  });
});
