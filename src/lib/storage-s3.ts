import type { S3Client } from "@aws-sdk/client-s3";

import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import type { ObjectStorage } from "./storage";

import { assertObjectKey, ObjectExistsError, signedUrlLifetime } from "./storage";

/**
 * Storage in any S3-compatible store (`STORAGE_DRIVER=s3`): Garage on a
 * server of its own (docs/deployment.md §6), or a provider's. The client is
 * built in object-storage.ts.
 *
 * An object is never overwritten. Every write asks the store to refuse one
 * that exists (`If-None-Match: *`), and a store that honours it answers 412.
 * Not every S3-compatible store does: Garage 2.1 ignores it. So a write first
 * asks whether the key is taken, which refuses a write repeated after the
 * first one, such as a retry. Two writes to one key at the same moment could
 * still both pass on such a store; the key keeps them apart, as every key ends
 * in a fresh random UUID (`newObjectKey`).
 */
function statusOf(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

/** Signs a request the way `getSignedUrl` does; replaceable so tests need no credentials. */
type Presign = (client: never, command: GetObjectCommand, options: { expiresIn: number }) => Promise<string>;

export function s3Storage(client: Pick<S3Client, "send">, bucket: string, presign: Presign = getSignedUrl as unknown as Presign): ObjectStorage {
  async function exists(key: string): Promise<boolean> {
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    }
    catch (err) {
      if (statusOf(err) === 404)
        return false;
      throw err;
    }
  }

  return {
    async put(key, body, { contentType }) {
      if (await exists(assertObjectKey(key)))
        throw new ObjectExistsError();
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          // Patient files: no cache between the store and the reader keeps one.
          CacheControl: "private, no-store",
          // Refused if something is there by now, on a store that honours it.
          IfNoneMatch: "*",
        }));
      }
      catch (err) {
        if (statusOf(err) === 412)
          throw new ObjectExistsError();
        throw err;
      }
    },

    async get(key) {
      try {
        const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: assertObjectKey(key) }));
        return object.Body ? await object.Body.transformToByteArray() : new Uint8Array();
      }
      catch (err) {
        if (statusOf(err) === 404)
          return null;
        throw err;
      }
    },

    async createSignedUrl(key, options = {}) {
      const command = new GetObjectCommand({ Bucket: bucket, Key: assertObjectKey(key) });
      return presign(client as never, command, { expiresIn: signedUrlLifetime(options.expiresInSeconds) });
    },

    async delete(key) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: assertObjectKey(key) }));
      }
      catch (err) {
        // S3 answers a delete of nothing with success; a store that answers 404 means the same.
        if (statusOf(err) !== 404)
          throw err;
      }
    },
  };
}
