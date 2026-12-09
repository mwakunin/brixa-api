import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { REGISTER_READERS } from "@/lib/controlled-register";
import { requireClinicalRole, requireMembershipRole } from "@/middlewares/auth";
import { clinicalResponses, facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * The controlled-drug register (rule 12): written by the stock ledger itself,
 * read by the pharmacist in charge, the facility admin and the auditor.
 */
const tags = ["Controlled drugs"];
const readers = requireMembershipRole(...REGISTER_READERS);
const pharmacists = requireClinicalRole("pharmacist");

const PersonSchema = z.object({ name: z.string(), licence: z.string().nullable() }).nullable();
const KINDS = ["brought_forward", "receipt", "receipt_reversed", "opening_balance", "transfer_out", "transfer_in", "dispense", "dispense_cancelled", "dispense_returned", "adjustment", "count"] as const;

const PageSchema = z.object({
  drug: z.object({ code: z.string(), genericName: z.string(), strength: z.string(), form: z.string(), controlledSchedule: z.string().nullable() }),
  store: z.object({ id: z.uuid(), name: z.string() }),
  /** Before the first line shown. */
  balanceBefore: z.number(),
  lines: z.array(z.object({
    at: z.string(),
    kind: z.enum(KINDS),
    batchNumber: z.string().nullable(),
    expiresOn: z.string().nullable(),
    quantityIn: z.number(),
    quantityOut: z.number(),
    balance: z.number(),
    patient: z.object({ id: z.uuid(), name: z.string(), opNumber: z.string().nullable() }).nullable(),
    /** A patient you may not see: the medicine is marked sensitive (rule 27). */
    patientHidden: z.boolean(),
    /** With the licence they held at the time. */
    prescriber: PersonSchema,
    recordedBy: PersonSchema,
    /** A receipt's, or its reversal's: the supplier and their delivery note or invoice. */
    supplier: z.string().nullable(),
    supplierReference: z.string().nullable(),
    /** An adjustment's kind, and the asker's words. */
    adjustment: z.object({ kind: z.enum(["expired", "damaged", "lost", "found", "correction", "other"]), reason: z.string().nullable() }).nullable(),
    /** Who saw a hand-over, a write-off or a count (gap 46). */
    witness: z.string().nullable(),
    /** A count's: its number, what was counted, and what the book held as it was counted. The balance is unchanged; its correction moves the stock. */
    count: z.object({ number: z.string(), counted: z.number(), expected: z.number() }).nullable(),
  })),
});

const QuerySchema = z.object({
  drugCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._/-]{0,31}$/, "A catalogue drug code"),
  storeId: z.uuid(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
}).refine(q => !q.from || !q.to || q.from <= q.to, { message: "From before to", path: ["to"] });

export const viewRegister = createRoute({
  tags,
  method: "get",
  path: "/controlled-register",
  summary: "A controlled drug's register in a store",
  description:
    "Every movement of the drug there, oldest first, 500 at a time (`?offset=` for the next), with the "
    + "running balance, the patient, the prescriber and who moved it, each with their licence then. On a medicine "
    + "marked sensitive, the patient shows to the pharmacist, to a member given its category, or through a "
    + "break-glass grant on that patient; to anyone else the line shows with `patientHidden`. Audited.",
  middleware: [readers] as const,
  request: { headers: facilityHeaders, query: QuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PageSchema, "The register's page"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(QuerySchema), "Invalid page"),
    ...tenantResponses,
  },
});

export type ViewRegisterRoute = typeof viewRegister;

const RefusalSchema = z.object({ message: z.string(), code: z.string() });

const ControlledDrugSchema = z.object({
  code: z.string(),
  genericName: z.string(),
  strength: z.string(),
  form: z.string(),
  /** Its national schedule; null for a drug added here. */
  schedule: z.enum(["I", "II", "III", "IV"]).nullable(),
  /** When and by whom it was added here; null for a scheduled drug. */
  addedAt: z.string().nullable(),
  addedByName: z.string().nullable(),
  /** Each store with a register page for it, by name, with its balance now. */
  stores: z.array(z.object({ storeId: z.uuid(), storeName: z.string(), balance: z.number() })),
});

const AddBodySchema = z.strictObject({
  drugCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._/-]{0,31}$/, "A catalogue drug code"),
});

export const listControlledDrugs = createRoute({
  tags,
  method: "get",
  path: "/controlled-drugs",
  summary: "The drugs controlled here",
  description:
    "Every drug the facility added to its controlled list, and every scheduled drug it stocks or has a register "
    + "page for, by name: its schedule, or when and by whom it was added, and each store's balance on the "
    + "register. The register's pages, without their lines, so not audited.",
  middleware: [readers] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ drugs: z.array(ControlledDrugSchema) }), "By name"),
    ...tenantResponses,
  },
});

export const addControlledDrug = createRoute({
  tags,
  method: "post",
  path: "/controlled-drugs",
  summary: "Add a drug to the controlled list",
  description:
    "By a pharmacist (gap 46, board 20), for good: a drug added is never removed. It is then controlled here as "
    + "a scheduled drug is, and what each store holds of it is brought into the register. Refused for a drug "
    + "already controlled (`already_controlled`), one not in the catalogue or retired (`drug_not_found`), and one "
    + "stocked here in two base units (`two_units`). Audited.",
  middleware: [pharmacists] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(AddBodySchema, "The drug") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ControlledDrugSchema, "Added"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not added"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(AddBodySchema), "Not a drug code"),
    ...clinicalResponses,
  },
});

export type ListControlledDrugsRoute = typeof listControlledDrugs;
export type AddControlledDrugRoute = typeof addControlledDrug;
