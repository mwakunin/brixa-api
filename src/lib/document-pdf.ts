import type { Column, Content, TDocumentDefinitions } from "pdfmake/interfaces";

import type { documents } from "@/db/schema";

import type { DocumentContent } from "./document-content";
import type { PrintedPictures } from "./facility-images";

import { printedDateTime } from "./dates";
import { verificationUrl } from "./verification";

/**
 * The printed page every document shares: the facility at the top, the
 * document's title, number and date, its own content, and a footer on every
 * page with the QR code that verifies it.
 *
 * Built from the stored document alone (rule 7), with the pictures it names
 * (`picturesOf`), which never change. Nothing here reads the facility or the
 * module that issued it, so a reprint years later says what the original
 * said.
 */

type IssuedDocument = typeof documents.$inferSelect;

const QR_SIZE = 64;
const MARGIN = 40;
/** The A4 page's width between the margins, and the most of its height a letterhead may take. */
const PRINT_WIDTH = 515;
const LETTERHEAD_HEIGHT = 140;
const LOGO_SIZE = 64;
/** A blank line's width: two fit across an A4 page between the margins. */
const BLANK_WIDTH = 220;

const styles = {
  issuer: { fontSize: 16, bold: true },
  title: { fontSize: 14, bold: true },
  muted: { color: "#555555", fontSize: 8 },
  label: { color: "#555555" },
  tableHeader: { bold: true },
  void: { bold: true, color: "#b00020", margin: [0, 16, 0, 0] as [number, number, number, number] },
};

function fieldsBlock(fields: DocumentContent["fields"]): Content[] {
  if (fields.length === 0)
    return [];

  return [{
    table: {
      widths: ["auto", "*"],
      body: fields.map(f => [{ text: f.label, style: "label" }, f.value]),
    },
    layout: "noBorders",
    margin: [0, 0, 0, 12],
  }];
}

function tableBlock(table: DocumentContent["table"]): Content[] {
  if (!table)
    return [];

  const header = table.columns.map(col => ({ text: col.label, style: "tableHeader", alignment: col.align }));
  const rows = table.rows.map(row => row.map((cell, i) => ({ text: cell, alignment: table.columns[i].align })));

  return [{
    table: {
      headerRows: 1,
      widths: table.columns.map(col => (col.align === "right" ? "auto" : "*")),
      body: [header, ...rows],
    },
    layout: "lightHorizontalLines",
    margin: [0, 0, 0, 12],
  }];
}

function totalsBlock(totals: DocumentContent["totals"]): Content[] {
  if (totals.length === 0)
    return [];

  return [{
    columns: [
      { width: "*", text: "" },
      {
        width: "auto",
        table: {
          body: totals.map(t => [
            { text: t.label, alignment: "right" },
            { text: t.value, alignment: "right", bold: true },
          ]),
        },
        layout: "noBorders",
      },
    ],
    margin: [0, 0, 0, 12],
  }];
}

/** Lines to sign or write on, two to a row, each over its label, kept whole on one page. */
function blanksBlock(blanks: DocumentContent["blanks"]): Content[] {
  if (!blanks?.length)
    return [];

  const blank = (label: string): Column => ({
    width: BLANK_WIDTH,
    stack: [
      { canvas: [{ type: "line", x1: 0, y1: 0, x2: BLANK_WIDTH, y2: 0, lineWidth: 0.5 }], margin: [0, 32, 0, 4] },
      { text: label, style: "label" },
    ],
  });
  const rows: Content[] = [];
  for (let i = 0; i < blanks.length; i += 2)
    rows.push({ columns: blanks.slice(i, i + 2).map(blank), columnGap: 32 });
  return [{ stack: rows, unbreakable: true, margin: [0, 4, 0, 12] }];
}

function voidBlock(doc: IssuedDocument): Content[] {
  if (!doc.voidedAt)
    return [];

  return [{
    text: `Voided on ${printedDateTime(doc.voidedAt)}. This document is no longer valid.`,
    style: "void",
  }];
}

/** The footer: the QR and its address, and the page count. */
function footerFor(url: string) {
  return (currentPage: number, pageCount: number): Content => ({
    margin: [MARGIN, 10, MARGIN, 0],
    columns: [
      { width: QR_SIZE + 8, qr: url, fit: QR_SIZE, eccLevel: "M" },
      {
        width: "*",
        margin: [0, 8, 0, 0],
        stack: [
          { text: "Scan to check this document is genuine", bold: true, fontSize: 9 },
          { text: url, style: "muted" },
        ],
      },
      { width: "auto", margin: [0, 8, 0, 0], text: `Page ${currentPage} of ${pageCount}`, style: "muted" },
    ],
  });
}

/**
 * The head of the page: the letterhead across it, or the logo beside the
 * facility's name, address and phone, or those alone. Its name and KMHFR
 * code are always printed as text: a picture is the facility's own word.
 */
function headBlock(issuer: DocumentContent["issuer"], pictures: PrintedPictures): Content[] {
  const codeLine = [`KMHFR ${issuer.kmhfrCode}`, issuer.county].filter(Boolean).join(" · ");
  if (pictures.letterhead) {
    return [
      { image: pictures.letterhead, fit: [PRINT_WIDTH, LETTERHEAD_HEIGHT], alignment: "center", margin: [0, 0, 0, 6] },
      { text: `${issuer.name} · ${codeLine}`, style: "muted", alignment: "center", margin: [0, 0, 0, 16] },
    ];
  }

  const reached = [issuer.address, issuer.phone && `Tel. ${localPhone(issuer.phone)}`].filter(Boolean).join(" · ");
  const named = [
    { text: issuer.name, style: "issuer" },
    ...(reached ? [{ text: reached, style: "muted" }] : []),
  ];
  if (!pictures.logo)
    return [...named, { text: codeLine, style: "muted", margin: [0, 0, 0, 16] }];
  return [{
    columns: [
      { width: LOGO_SIZE, image: pictures.logo, fit: [LOGO_SIZE, LOGO_SIZE] },
      { width: "*", stack: [...named, { text: codeLine, style: "muted" }], margin: [12, 8, 0, 0] },
    ],
    margin: [0, 0, 0, 16],
  }];
}

/** A Kenyan number as it is dialled here, 0712 345 678; another country's as it is kept. */
function localPhone(e164: string): string {
  return e164.replace(/^\+254(\d{3})(\d{3})(\d{3})$/, "0$1 $2 $3");
}

export function documentDefinition(doc: IssuedDocument, pictures: PrintedPictures = {}): TDocumentDefinitions {
  const { content } = doc;

  return {
    info: { title: `${content.title} ${doc.number}` },
    pageSize: "A4",
    pageMargins: [MARGIN, MARGIN, MARGIN, 100],
    defaultStyle: { font: "Roboto", fontSize: 10 },
    styles,
    watermark: doc.voidedAt ? { text: "VOID", opacity: 0.12, bold: true } : undefined,
    content: [
      ...headBlock(content.issuer, pictures),
      {
        columns: [
          { width: "*", text: content.title, style: "title" },
          { width: "auto", alignment: "right", stack: [`No. ${doc.number}`, printedDateTime(doc.issuedAt)] },
        ],
        margin: [0, 0, 0, 12],
      },
      ...fieldsBlock(content.fields),
      ...tableBlock(content.table),
      ...totalsBlock(content.totals),
      ...content.notes.map((note): Content => ({ text: note, style: "muted", margin: [0, 0, 0, 4] })),
      ...blanksBlock(content.blanks),
      ...voidBlock(doc),
    ],
    footer: footerFor(verificationUrl(doc.verificationCode)),
  };
}

/** A made-up receipt, for the facility admin to see how its pictures print. It is no document: nothing is numbered, and its QR verifies nothing. */
export function sampleDefinition(facilityId: string, issuer: DocumentContent["issuer"], pictures: PrintedPictures): TDocumentDefinitions {
  const definition = documentDefinition({
    id: facilityId,
    facilityId,
    kind: "receipt",
    number: "SAMPLE",
    verificationCode: "sample",
    issuedAt: new Date(),
    issuedBy: null,
    voidedAt: null,
    voidReason: null,
    content: {
      title: "Receipt",
      fields: [{ label: "Received from", value: "Sample Patient" }, { label: "Patient no.", value: "OP0000" }, { label: "Paid by", value: "Cash" }],
      table: {
        columns: [{ label: "Item", align: "left" }, { label: "Amount", align: "right" }],
        rows: [["Consultation", "KES 500.00"], ["Malaria rapid test", "KES 300.00"]],
      },
      totals: [{ label: "Total paid", value: "KES 800.00" }],
      notes: ["This is a sample. It is not a receipt."],
      issuer,
    },
  }, pictures);
  return { ...definition, watermark: { text: "SAMPLE", opacity: 0.12, bold: true } };
}
