import type { S3Client } from "@aws-sdk/client-s3";

import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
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
 * Not every S3-compatible store does: Garage 2.1 ignores it. There the key
 * alone keeps writes apart, as every key ends in a fresh random UUID
 * (`newObjectKey`), so no two writes name the same object.
 */
function statusOf(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

/** Signs a request the way `getSignedUrl` does; replaceable so tests need no credentials. */
type Presign = (client: never, command: GetObjectCommand, options: { expiresIn: number }) => Promise<string>;

export function s3Storage(client: Pick<S3Client, "send">, bucket: string, presign: Presign = getSignedUrl as unknown as Presign): ObjectStorage {
  return {
    async put(key, body, { contentType }) {
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: assertObjectKey(key),
          Body: body,
          ContentType: contentType,
          // Patient files: no cache between the store and the reader keeps one.
          CacheControl: "private, no-store",
          // Only if nothing is there yet, where the store checks.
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
