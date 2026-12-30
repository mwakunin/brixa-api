import type { AppOpenAPI } from "@/lib/types";

import env from "@/env";
import configureOpenAPI from "@/lib/configure-open-api";
import createApp from "@/lib/create-app";
import adjustments from "@/routes/adjustments/adjustments.index";
import allergies from "@/routes/allergies/allergies.index";
import appointments from "@/routes/appointments/appointments.index";
import approvals from "@/routes/approvals/approvals.index";
import breakGlass from "@/routes/break-glass/break-glass.index";
import charges from "@/routes/charges/charges.index";
import consultation from "@/routes/consultation/consultation.index";
import controlledRegister from "@/routes/controlled-register/controlled-register.index";
import diagnoses from "@/routes/diagnoses/diagnoses.index";
import dispenseReturns from "@/routes/dispense-returns/dispense-returns.index";
import dispensing from "@/routes/dispensing/dispensing.index";
import documents from "@/routes/documents/documents.index";
import encounters from "@/routes/encounters/encounters.index";
import facility from "@/routes/facility/facility.index";
import goodsReceived from "@/routes/goods-received/goods-received.index";
import health from "@/routes/health.route";
import index from "@/routes/index.route";
import internal from "@/routes/internal.route";
import invitations from "@/routes/invitations/invitations.index";
import invoices from "@/routes/invoices/invoices.index";
import labTests from "@/routes/lab-tests/lab-tests.index";
import lab from "@/routes/lab/lab.index";
import localFiles from "@/routes/local-files.route";
import me from "@/routes/me/me.index";
import mpesa from "@/routes/mpesa/mpesa.index";
import notes from "@/routes/notes/notes.index";
import observations from "@/routes/observations/observations.index";
import orders from "@/routes/orders/orders.index";
import patients from "@/routes/patients/patients.index";
import paymentReversals from "@/routes/payment-reversals/payment-reversals.index";
import payments from "@/routes/payments/payments.index";
import prescriptions from "@/routes/prescriptions/prescriptions.index";
import prices from "@/routes/prices/prices.index";
import queues from "@/routes/queues/queues.index";
import refunds from "@/routes/refunds/refunds.index";
import reports from "@/routes/reports/reports.index";
import resultReviews from "@/routes/result-reviews/result-reviews.index";
import sensitiveDrugs from "@/routes/sensitive-drugs/sensitive-drugs.index";
import shifts from "@/routes/shifts/shifts.index";
import staff from "@/routes/staff/staff.index";
import standIns from "@/routes/stand-ins/stand-ins.index";
import stockAdjustments from "@/routes/stock-adjustments/stock-adjustments.index";
import stockAlerts from "@/routes/stock-alerts/stock-alerts.index";
import stockItems from "@/routes/stock-items/stock-items.index";
import stockTakes from "@/routes/stock-takes/stock-takes.index";
import stockTransfers from "@/routes/stock-transfers/stock-transfers.index";
import stores from "@/routes/stores/stores.index";
import superadmin from "@/routes/superadmin/superadmin.index";
import verify from "@/routes/verify/verify.index";
import wards from "@/routes/wards/wards.index";
import webhooks from "@/routes/webhooks/webhooks.index";

const app = createApp();

/**
 * The API's description (`/doc`) and the page that shows it (`/reference`)
 * are for development, where the staff app's types are generated from them.
 * In production nothing reads them, and writing the description takes seconds
 * of a small server's one processor, for anyone who asks.
 */
if (env.NODE_ENV !== "production")
  configureOpenAPI(app);

/**
 * Routes outside any facility: no tenant transaction, no `c.var.db`.
 *
 * `me` lists a user's own memberships, which is what lets them choose a
 * facility in the first place. `superadmin` works across facilities on the
 * owner connection. `invitations` is reached from an emailed link, with no
 * session and no facility: the token names the invitation. `verify` is
 * reached from a printed document's QR code, the same way: the code names the
 * document. `webhooks` is Safaricom calling back: the token in the path names
 * the facility. `internal` is for Cloud Tasks and Cloud Scheduler alone, each
 * call carrying a Google-signed identity token, and is served only with
 * `JOBS_DRIVER=google`: on a server of its own, nothing calls it.
 *
 * These must stay ahead of the tenant routers, which register `withFacility`
 * at `/*` (app.test.ts checks it).
 */
const unscopedRoutes = [
  index,
  health,
  me,
  superadmin,
  invitations,
  verify,
  webhooks,
  ...(env.JOBS_DRIVER === "google" ? [internal] : []),
] as const;

/**
 * The local storage driver's download links, served only while that driver
 * is configured; production cannot configure it (env.ts).
 */
const developmentRoutes = env.STORAGE_DRIVER === "local" ? [localFiles] : [];

/**
 * Routers whose handlers see `facility`, `membership` and `db`.
 *
 * The cast is a limitation of Hono's types, not a hole: `app.route()` needs the
 * sub-app's Env to be assignable to the parent's, and a tenant router's Env has
 * strictly more variables. Each sub-router carries `withFacility` itself, so
 * the variables are set before any of its handlers runs, and inside the router
 * the strong typing still holds.
 */
const tenantRoutes = [
  facility,
  staff,
  standIns,
  documents,
  patients,
  encounters,
  queues,
  appointments,
  breakGlass,
  observations,
  allergies,
  consultation,
  diagnoses,
  notes,
  labTests,
  orders,
  prescriptions,
  lab,
  stores,
  stockItems,
  goodsReceived,
  stockTransfers,
  dispensing,
  dispenseReturns,
  stockAdjustments,
  sensitiveDrugs,
  controlledRegister,
  stockTakes,
  stockAlerts,
  resultReviews,
  wards,
  prices,
  charges,
  invoices,
  adjustments,
  shifts,
  payments,
  paymentReversals,
  refunds,
  approvals,
  mpesa,
  reports,
] as unknown as readonly AppOpenAPI[];

[...unscopedRoutes, ...developmentRoutes, ...tenantRoutes].forEach((route) => {
  app.route("/", route);
});

export type AppType = typeof unscopedRoutes[number];

export default app;
