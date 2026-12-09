import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { MAX_PATIENT_ROWS, PATIENT_HEADER } from "@/lib/patient-import";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, KeyReusedSchema, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * The paper register's patient list, loaded once at go-live by the facility
 * admin (gap 51). Never with real patients' data anywhere but the live system.
 */
const tags = ["Patients"];
const adminOnly = requireMembershipRole("facility_admin");

const BodySchema = z.strictObject({
  /** `name,sex,age,seen_on,phone,op_number,residence`, then one row per patient. */
  csv: z.string().min(1).max(3_000_000),
});

const RowSchema = z.object({
  row: z.number(),
  givenName: z.string().nullable(),
  middleNames: z.string().nullable(),
  familyName: z.string().nullable(),
  sex: z.enum(["male", "female", "intersex"]).nullable(),
  /** Estimated, from the age on the day it was recorded. */
  dateOfBirth: z.string().nullable(),
  /** E.164; null when the list has none. */
  phone: z.string().nullable(),
  /** As it will be stored; null when one is given from the series at loading. */
  opNumber: z.string().nullable(),
  /** Not of the series' shape: kept as written, in capitals. */
  opNumberKept: z.boolean(),
  residence: z.string().nullable(),
  /** Loaded all the same: another row that is probably the same person. */
  warnings: z.array(z.string()),
  problems: z.array(z.string()),
});

const RefusalSchema = z.object({
  message: z.string(),
  code: z.enum(["unreadable", "has_problems", "changed_meanwhile", "already_imported"]),
  /** The rows with problems, for `has_problems`. */
  rows: z.array(RowSchema).optional(),
});

const RULES
  = `The header is \`${PATIENT_HEADER.join(",")}\`, at most ${MAX_PATIENT_ROWS.toLocaleString("en")} rows. `
    + "`name` is split by word, given name first and family name last; `sex` is M, F or I; `age` is whole years on `seen_on` "
    + "(written 2024-03-31), which make an estimated date of birth; `phone` and `residence` may be empty. An `op_number` "
    + "written as the facility's series writes them (`op 1234` for `OP1234`) is stored that way and the series continues "
    + "above the highest; any other is kept as written, in capitals; an empty one is given the series' next. An OP number "
    + "on two rows, or already a patient's, is a problem. Every imported patient's ID, and any missing phone, is `not_recorded`. "
    + "The list is loaded once: after it, both answer `already_imported`.";

export const previewPatientImport = createRoute({
  tags,
  method: "post",
  path: "/patients/import/preview",
  summary: "Check the paper register's patient list before loading it",
  description: `Each row as it would be loaded, with every problem in the file and rows that are probably the same person, writing nothing. ${RULES}`,
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(BodySchema, "The list") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      rows: z.array(RowSchema),
      /** What the desk gives next once it is loaded. */
      nextOpNumber: z.string(),
    }), "Row by row"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([RefusalSchema, KeyReusedSchema]), "Not a file this reads, the list already loaded, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(BodySchema), "No file"),
    ...tenantResponses,
  },
});

export const importPatients = createRoute({
  tags,
  method: "post",
  path: "/patients/import",
  summary: "Load the paper register's patient list",
  description:
    "Whole or not at all: one row with a problem refuses the file, listing every such row. Each row becomes a patient "
    + "marked `importedAt`; rows that are probably the same person are loaded, for the desk to mark once seen. "
    + `One audit entry counts them, naming nobody. ${RULES}`,
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(BodySchema, "The list") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(z.object({
      imported: z.number(),
      /** Numbers not of the series' shape, kept as written. */
      numbersKept: z.number(),
      /** Rows with none, given the series' next. */
      numbersIssued: z.number(),
      nextOpNumber: z.string(),
    }), "Loaded"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([RefusalSchema, KeyReusedSchema]), "Not loaded, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(BodySchema), "No file"),
    ...tenantResponses,
  },
});

export type PreviewPatientImportRoute = typeof previewPatientImport;
export type ImportPatientsRoute = typeof importPatients;
