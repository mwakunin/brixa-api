import type { Buffer } from "node:buffer";
import type { Metadata } from "sharp";

import { and, eq } from "drizzle-orm";
import sharp from "sharp";

import type { AppDb } from "@/db";

import { facilities, facilityImages } from "@/db/schema";

import { recordAudit } from "./audit";

/**
 * A facility's logo and letterhead (SCHEMA.md §6.2): pictures its admin
 * uploads. The logo shows beside the facility's name in the staff app, and
 * at the head of what it prints when it has no letterhead; the letterhead
 * runs across the top of what it prints.
 *
 * Kept in the database, not in file storage: they are two small pictures
 * every receipt may need, so printing depends on nothing else being up, the
 * database's backup holds them, and RLS guards them as it does any row.
 *
 * What is stored is never the file sent. It is decoded and drawn afresh, so
 * nothing hidden in the file (a location, a script, bytes after the picture)
 * reaches a page or a printout.
 */

export const FACILITY_IMAGE_KINDS = ["logo", "letterhead"] as const;
export type FacilityImageKind = (typeof FACILITY_IMAGE_KINDS)[number];

/** The largest file taken, before it is drawn afresh: a phone's photo passes, a scanner's raw page does not. */
export const FACILITY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** The most pixels decoded: a small file can unpack to a picture that fills the memory. */
const MAX_PIXELS = 40_000_000;

/** The logo as kept: twice the size it is shown or printed at. */
const LOGO_EDGE = 400;
const LOGO_LEAST = 64;
/** The letterhead as kept: the width of an A4 page's print at about 220 dots an inch. */
const LETTERHEAD_WIDTH = 1600;
const LETTERHEAD_LEAST = 600;
/** Width over height: less than this is a whole page, or a logo, sent as a letterhead. */
const LETTERHEAD_SHAPE = 2.5;

// One picture at a time and nothing kept between them: uploads are rare, and the machine is small.
sharp.concurrency(1);
sharp.cache(false);

export type FacilityImageProblem = "not_a_picture" | "too_large" | "too_small" | "not_a_letterhead";

const PROBLEMS: Record<FacilityImageProblem, string> = {
  not_a_picture: "That file is not a PNG or JPEG picture, or it is damaged",
  too_large: "That picture is too large. Save it smaller, at most 5 MB, and try again",
  too_small: "That picture is too small to print clearly. Use a larger one",
  not_a_letterhead: "A letterhead is a wide strip: only the top of the page, not the whole page. Crop it and try again",
};

export class FacilityImageError extends Error {
  constructor(readonly code: FacilityImageProblem) {
    super(PROBLEMS[code]);
    this.name = "FacilityImageError";
  }
}

/** What each kind is kept as: a logo keeps its clear background; a letterhead goes into a PDF as it is. */
export const FACILITY_IMAGE_TYPES = { logo: "image/png", letterhead: "image/jpeg" } as const satisfies Record<FacilityImageKind, string>;

export interface PreparedImage { bytes: Buffer; width: number; height: number }

/**
 * Checks a picture and draws it afresh, a letterhead on white.
 */
export async function prepareImage(kind: FacilityImageKind, file: Uint8Array): Promise<PreparedImage> {
  if (file.byteLength > FACILITY_IMAGE_MAX_BYTES)
    throw new FacilityImageError("too_large");
  // The first bytes decide, before any decoder sees the file: only these two are ever opened.
  if (!isPng(file) && !isJpeg(file))
    throw new FacilityImageError("not_a_picture");

  const read = () => sharp(file, { limitInputPixels: false, failOn: "error" });
  const { width, height } = await read().metadata().then(shownSize, () => {
    throw new FacilityImageError("not_a_picture");
  });
  if (width * height > MAX_PIXELS)
    throw new FacilityImageError("too_large");
  if (kind === "logo" ? Math.max(width, height) < LOGO_LEAST : width < LETTERHEAD_LEAST)
    throw new FacilityImageError("too_small");
  if (kind === "letterhead" && width / height < LETTERHEAD_SHAPE)
    throw new FacilityImageError("not_a_letterhead");

  // Turned as its camera noted, then the note is dropped with the rest of what the file carried.
  const upright = read().autoOrient().toColourspace("srgb");
  const drawn = kind === "logo"
    ? upright.resize({ width: LOGO_EDGE, height: LOGO_EDGE, fit: "inside", withoutEnlargement: true }).png({ compressionLevel: 9 })
    : upright.resize({ width: LETTERHEAD_WIDTH, withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 90, chromaSubsampling: "4:4:4" });
  const { data, info } = await drawn.toBuffer({ resolveWithObject: true }).catch(() => {
    throw new FacilityImageError("not_a_picture");
  });
  return { bytes: data, width: info.width, height: info.height };
}

function isPng(file: Uint8Array): boolean {
  return [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A].every((byte, i) => file[i] === byte);
}

function isJpeg(file: Uint8Array): boolean {
  return [0xFF, 0xD8, 0xFF].every((byte, i) => file[i] === byte);
}

/** A picture's size as it is looked at: orientations 5 to 8 lie on their side. */
function shownSize({ width, height, orientation }: Metadata): { width: number; height: number } {
  return (orientation ?? 1) >= 5 ? { width: height, height: width } : { width, height };
}

const COLUMN = { logo: "logoId", letterhead: "letterheadId" } as const satisfies Record<FacilityImageKind, keyof typeof facilities.$inferSelect>;

/**
 * Sets the facility's logo or letterhead, or takes it off with null. The one
 * before is kept: what was printed with it is printed with it again.
 */
export async function setFacilityImage(
  tx: AppDb,
  input: { facilityId: string; kind: FacilityImageKind; image: PreparedImage | null; actor: { userId: string; membershipId: string } },
): Promise<void> {
  const { facilityId, kind, image, actor } = input;
  // Locked, so two changes at once are made in turn and the audit names what each replaced.
  const [current] = await tx.select({ logoId: facilities.logoId, letterheadId: facilities.letterheadId }).from(facilities).where(eq(facilities.id, facilityId)).for("update");
  const from = current[COLUMN[kind]];
  if (image === null && from === null)
    return;

  const to = image === null
    ? null
    : (await tx.insert(facilityImages).values({ facilityId, kind, ...image, uploadedBy: actor.membershipId }).returning({ id: facilityImages.id }))[0].id;
  await tx.update(facilities).set({ [COLUMN[kind]]: to }).where(eq(facilities.id, facilityId));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "facility.updated",
    entityType: "facility",
    entityId: facilityId,
    summary: `${to ? "Set" : "Cleared"} the facility's ${kind}`,
    detail: { [COLUMN[kind]]: { from, to } },
  });
}

/** One picture of this facility's, current or not, or null. */
export async function facilityImage(tx: AppDb, facilityId: string, id: string): Promise<typeof facilityImages.$inferSelect | null> {
  const [image] = await tx.select().from(facilityImages).where(and(eq(facilityImages.facilityId, facilityId), eq(facilityImages.id, id))).limit(1);
  return image ?? null;
}

/** The pictures a printed page may carry, as data URLs, which pdfmake takes without fetching anything. */
export interface PrintedPictures { logo?: string; letterhead?: string }

export function dataUrl(kind: FacilityImageKind, bytes: Buffer): string {
  return `data:${FACILITY_IMAGE_TYPES[kind]};base64,${bytes.toString("base64")}`;
}

/** The pictures a document was issued with: its letterhead, or its logo when it had none. */
export async function picturesOf(tx: AppDb, facilityId: string, issuer: { logoId?: string | null; letterheadId?: string | null }): Promise<PrintedPictures> {
  const id = issuer.letterheadId ?? issuer.logoId;
  const image = id ? await facilityImage(tx, facilityId, id) : null;
  return image ? { [image.kind]: dataUrl(image.kind, image.bytes) } : {};
}
