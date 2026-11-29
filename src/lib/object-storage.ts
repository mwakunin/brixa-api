import { S3Client } from "@aws-sdk/client-s3";
import { Storage } from "@google-cloud/storage";

import env from "@/env";

import type { ObjectStorage } from "./storage";

import { gcsStorage } from "./storage-gcs";
import { localStorage } from "./storage-local";
import { s3Storage } from "./storage-s3";

/**
 * An S3 client for the configured store. Path-style, which self-hosted stores
 * such as Garage expect. Checksums only where a request needs one: newer SDKs
 * add them to every request by default, and not every S3-compatible store
 * accepts them.
 */
export function s3Client(options: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string }): S3Client {
  return new S3Client({
    endpoint: options.endpoint,
    region: options.region,
    forcePathStyle: true,
    credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

function configured(): ObjectStorage {
  switch (env.STORAGE_DRIVER) {
    case "gcs":
      return gcsStorage(new Storage(), env.STORAGE_BUCKET!);
    case "s3":
      return s3Storage(s3Client({
        endpoint: env.STORAGE_S3_ENDPOINT!,
        region: env.STORAGE_S3_REGION,
        accessKeyId: env.STORAGE_S3_ACCESS_KEY_ID!,
        secretAccessKey: env.STORAGE_S3_SECRET_ACCESS_KEY!,
      }), env.STORAGE_BUCKET!);
    default:
      return localStorage({ root: env.STORAGE_LOCAL_DIR, baseUrl: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });
  }
}

/**
 * The configured storage: Cloud Storage or an S3-compatible store in
 * production (env.ts insists on one), the local disk otherwise. Code that
 * stores files imports this, and its tests build their own with
 * `localStorage`, `gcsStorage` or `s3Storage`.
 */
export const storage: ObjectStorage = configured();
