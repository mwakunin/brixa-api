import { eq } from "drizzle-orm";
import { Buffer } from "node:buffer";
import sharp from "sharp";
import { beforeEach, describe, expect, it } from "vitest";

import type { PrintedContent } from "@/lib/document-content";
import type { TestUser } from "@/test/helpers";

import app from "@/app";
import db from "@/db";
import { auditLog, facilityImages, idempotentRequests } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { documentDefinition } from "@/lib/document-pdf";
import { issueDocument } from "@/lib/documents";
import { picturesOf } from "@/lib/facility-images";
import { registerSeries } from "@/lib/number-series";
import { facilityHeaders, makeFacility, resetDb, signedInUserAt } from "@/test/helpers";

const RECEIPT: PrintedContent = { title: "Receipt", fields: [{ label: "Received from", value: "Wanjiru Kamau" }], totals: [{ label: "Total paid", value: "KES 1,500.00" }] };

async function picture(width: number, height: number, format: "png" | "jpeg" | "webp" = "png") {
  return (await sharp({ create: { width, height, channels: 4, background: { r: 20, g: 90, b: 160, alpha: 0.5 } } }).toFormat(format).toBuffer()).toString("base64");
}

async function hospital() {
  const facility = await makeFacility({ name: "Amani Hospital" });
  await runAsFacility(facility.id, tx => registerSeries(tx, { facilityId: facility.id, kind: "receipt", prefix: "RCT-", resetPeriod: "yearly" }));
  return { facility, admin: await signedInUserAt(facility.id, ["facility_admin"]) };
}

function send(facilityId: string, person: TestUser, method: string, path: string, body?: unknown) {
  const sent = body === undefined ? undefined : JSON.stringify(body);
  return app.request(path, {
    method,
    // The length, as a browser says it: a file's limit is judged by it (middlewares/body-size.ts).
    headers: { ...facilityHeaders(facilityId, person), ...(sent === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(sent)) }) },
    body: sent,
  });
}

const issue = (facilityId: string) => runAsFacility(facilityId, tx => issueDocument(tx, { facilityId, kind: "receipt", content: RECEIPT, issuedBy: null }));

describe("a facility's logo and letterhead", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("sets a logo, shows it to every member, and takes it off, each on record", async () => {
    const { facility, admin } = await hospital();

    const set = await send(facility.id, admin, "PUT", "/facility/images/logo", { file: await picture(1000, 500) });
    expect(set.status).toBe(200);
    const { logoId, letterheadId } = await set.json();
    expect(letterheadId).toBeNull();

    const nurse = await signedInUserAt(facility.id, ["nurse"]);
    const mine = await (await app.request("/me/facilities", { headers: nurse.headers })).json();
    expect(mine.facilities[0].logoId).toBe(logoId);
    const shown = await send(facility.id, nurse, "GET", `/facility/images/${logoId}`);
    expect(shown.headers.get("content-type")).toBe("image/png");
    // Checked with the API each time: a membership may have ended since.
    expect(shown.headers.get("cache-control")).toBe("private, no-cache");
    // Made smaller, its shape and its clear background kept.
    expect(await sharp(Buffer.from(await shown.arrayBuffer())).metadata()).toMatchObject({ format: "png", width: 400, height: 200, hasAlpha: true });

    const cleared = await send(facility.id, admin, "PUT", "/facility/images/logo", { file: null });
    expect((await cleared.json()).logoId).toBeNull();
    // Kept: what was printed with it is printed with it again.
    expect(await db.select({ id: facilityImages.id }).from(facilityImages)).toEqual([{ id: logoId }]);

    const audited = await db.select({ summary: auditLog.summary, detail: auditLog.detail }).from(auditLog).where(eq(auditLog.action, "facility.updated"));
    expect(audited).toEqual([
      { summary: "Set the facility's logo", detail: { logoId: { from: null, to: logoId } } },
      { summary: "Cleared the facility's logo", detail: { logoId: { from: logoId, to: null } } },
    ]);
  });

  it("prints a document with the letterhead it was issued with, whatever the facility has since", async () => {
    const { facility, admin } = await hospital();
    const before = await issue(facility.id);
    await send(facility.id, admin, "PATCH", "/facility", { phone: "0712 345 678", address: "P.O. Box 120-20100, Nakuru" });
    const { logoId } = await (await send(facility.id, admin, "PUT", "/facility/images/logo", { file: await picture(300, 300) })).json();
    const withLogo = await issue(facility.id);
    const { letterheadId } = await (await send(facility.id, admin, "PUT", "/facility/images/letterhead", { file: await picture(2400, 480, "jpeg") })).json();
    const withLetterhead = await issue(facility.id);
    await send(facility.id, admin, "PUT", "/facility/images/letterhead", { file: null });

    expect(withLetterhead.content.issuer).toMatchObject({ logoId, letterheadId, phone: "+254712345678" });
    const printed = (document: typeof before) => runAsFacility(facility.id, async tx => JSON.stringify(documentDefinition(document, await picturesOf(tx, facility.id, document.content.issuer)).content));
    expect(await printed(before)).not.toContain("data:image");
    expect(await printed(withLogo)).toContain("data:image/png");
    expect(await printed(withLogo)).toContain("P.O. Box 120-20100, Nakuru · Tel. 0712 345 678");
    expect(await printed(withLetterhead)).toContain("data:image/jpeg");
    expect(await printed(withLetterhead)).not.toContain("data:image/png");
    // The name and code are printed as text under it.
    expect(await printed(withLetterhead)).toContain(`Amani Hospital · KMHFR ${facility.kmhfrCode}`);

    // Each renders, the pictures decoded by the PDF itself.
    const cashier = await signedInUserAt(facility.id, ["cashier"]);
    for (const document of [before, withLogo, withLetterhead]) {
      const pdf = Buffer.from(await (await send(facility.id, cashier, "GET", `/documents/${document.id}/pdf`)).arrayBuffer()).toString("latin1");
      expect(pdf.startsWith("%PDF-")).toBe(true);
      expect(pdf.includes("/Subtype /Image")).toBe(document !== before);
    }
  });

  it("shows how a picture would print, and keeps nothing", async () => {
    const { facility, admin } = await hospital();

    const sample = await send(facility.id, admin, "POST", "/facility/images/letterhead/sample", { file: await picture(1500, 300) });

    expect(sample.status).toBe(200);
    expect(sample.headers.get("content-type")).toBe("application/pdf");
    expect(await db.select().from(facilityImages)).toEqual([]);
  });

  it("gives a whole sample each time one is asked for under the same key, and keeps none", async () => {
    const { facility, admin } = await hospital();
    const body = JSON.stringify({ file: await picture(300, 300) });
    const ask = () => app.request("/facility/images/logo/sample", {
      method: "POST",
      headers: { ...facilityHeaders(facility.id, admin), "content-type": "application/json", "idempotency-key": "sample-of-the-logo" },
      body,
    });

    for (const sample of [await ask(), await ask()]) {
      expect([sample.status, sample.headers.get("idempotent-replayed")]).toEqual([200, null]);
      const pdf = Buffer.from(await sample.arrayBuffer());
      expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      // Never kept as text on the way: a PDF holds bytes that text cannot, which reading it as text changes.
      expect(Buffer.from(pdf.toString("utf8")).equals(pdf)).toBe(false);
    }
    expect(await db.select().from(idempotentRequests)).toEqual([]);
  });

  it("refuses what is not a picture it can use, and says why", async () => {
    const { facility, admin } = await hospital();
    const svg = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"900\" height=\"200\"><script>1</script></svg>").toString("base64");
    const cut = Buffer.from(await picture(900, 200), "base64").subarray(0, 60).toString("base64");

    for (const [kind, file, code] of [
      ["logo", svg, "not_a_picture"],
      ["logo", await picture(300, 300, "webp"), "not_a_picture"],
      ["letterhead", cut, "not_a_picture"],
      ["logo", await picture(40, 40), "too_small"],
      ["letterhead", await picture(400, 80), "too_small"],
      // A whole A4 page.
      ["letterhead", await picture(1240, 1754), "not_a_letterhead"],
      ["logo", await picture(8000, 6000), "too_large"],
    ] as const) {
      for (const [method, path] of [["PUT", `/facility/images/${kind}`], ["POST", `/facility/images/${kind}/sample`]] as const) {
        const res = await send(facility.id, admin, method, path, { file });
        expect(res.status, `${method} ${code}`).toBe(409);
        expect((await res.json()).code).toBe(code);
      }
    }
    expect((await send(facility.id, admin, "PUT", "/facility/images/logo", { file: "not base64!" })).status).toBe(422);
    expect(await db.select().from(facilityImages)).toEqual([]);
  });

  it("drops what a photo carries, and turns it the way it was held", async () => {
    const { facility, admin } = await hospital();
    const photo = await sharp({ create: { width: 300, height: 1200, channels: 3, background: "#ffffff" } })
      .withExif({ IFD0: { Copyright: "secret place" } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const { letterheadId } = await (await send(facility.id, admin, "PUT", "/facility/images/letterhead", { file: photo.toString("base64") })).json();

    const [kept] = await db.select().from(facilityImages).where(eq(facilityImages.id, letterheadId));
    expect(kept).toMatchObject({ width: 1200, height: 300 });
    const metadata = await sharp(kept.bytes).metadata();
    expect(metadata.exif).toBeUndefined();
    expect(metadata.orientation).toBeUndefined();
  });

  it("is the facility admin's to change, and another facility's is not found", async () => {
    const { facility, admin } = await hospital();
    const { logoId } = await (await send(facility.id, admin, "PUT", "/facility/images/logo", { file: await picture(200, 200) })).json();
    const finance = await signedInUserAt(facility.id, ["finance_manager"]);
    expect((await send(facility.id, finance, "PUT", "/facility/images/logo", { file: null })).status).toBe(403);
    expect((await send(facility.id, finance, "POST", "/facility/images/logo/sample", { file: await picture(200, 200) })).status).toBe(403);

    const other = await hospital();
    expect((await send(other.facility.id, other.admin, "GET", `/facility/images/${logoId}`)).status).toBe(404);
  });

  it("never lets the runtime role point a facility at another's picture, nor change one", async () => {
    const { facility, admin } = await hospital();
    const { logoId } = await (await send(facility.id, admin, "PUT", "/facility/images/logo", { file: await picture(200, 200) })).json();
    const other = await makeFacility();

    await expect(db.execute(`UPDATE facilities SET logo_id = '${logoId}' WHERE id = '${other.id}'`)).rejects.toThrow();
    await expect(db.execute(`UPDATE facility_images SET width = 1 WHERE id = '${logoId}'`)).rejects.toThrow();
  });
});
