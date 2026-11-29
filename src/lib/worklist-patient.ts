import { alias } from "drizzle-orm/pg-core";

import { memberships, orders, patientNumbers, patients, user } from "@/db/schema";

import { ageInYears } from "./dates";

/** The patient a lab list names, so whoever works from it knows whose sample or result it is. */
export interface WorklistPatient {
  id: string;
  name: string;
  opNumber: string | null;
  sex: (typeof patients.$inferSelect)["sex"];
  ageYears: number;
}

/** The columns `patientOf` reads, for a query joining `patients` and their outpatient number. */
export const patientColumns = {
  patientId: patients.id,
  givenName: patients.givenName,
  middleNames: patients.middleNames,
  familyName: patients.familyName,
  sex: patients.sex,
  dateOfBirth: patients.dateOfBirth,
  opNumber: patientNumbers.number,
};

export function patientOf(r: { patientId: string; givenName: string; middleNames: string | null; familyName: string; sex: WorklistPatient["sex"]; dateOfBirth: string; opNumber: string | null }, today?: string): WorklistPatient {
  return {
    id: r.patientId,
    name: [r.givenName, r.middleNames, r.familyName].filter(Boolean).join(" "),
    opNumber: r.opNumber,
    sex: r.sex,
    ageYears: ageInYears(r.dateOfBirth, today),
  };
}

/**
 * Who asked for an order's tests, as a lab list names them: the clinician
 * here (no facility), or the outside doctor and their facility. None when
 * the client asked for the tests themselves.
 */
export interface RequestedBy {
  name: string;
  facility: string | null;
}

/** The clinician who placed an order, for a query joining `orders`: left-joined, as a walk-in's order has none. */
export const orderingMembership = alias(memberships, "ordering_membership");
export const orderer = alias(user, "orderer");

/** The columns `requestedByOf` reads, for a query joining `orders`, `orderingMembership` and `orderer`. */
export const requesterColumns = {
  ordererName: orderer.name,
  requesterName: orders.requesterName,
  requesterFacility: orders.requesterFacility,
};

export function requestedByOf(r: { ordererName: string | null; requesterName: string | null; requesterFacility: string | null }): RequestedBy | null {
  if (r.requesterName)
    return { name: r.requesterName, facility: r.requesterFacility };
  return r.ordererName ? { name: r.ordererName, facility: null } : null;
}
