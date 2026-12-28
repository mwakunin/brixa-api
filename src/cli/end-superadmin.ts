/* eslint-disable no-console */
import { parseArgs } from "node:util";

import { errorLine } from "@/lib/error-summary";
import { endSuperadmin, SuperadminError } from "@/lib/superadmins";

/**
 * Turns off a platform superadmin, such as one who has left.
 *
 *   pnpm superadmin:end --email old@example.com --reason "Left Brixa on 5 January"
 *
 * Refused for the last one. Run with the target environment's .env (or env
 * vars): it writes to that database.
 */
async function main() {
  const { values } = parseArgs({ options: { email: { type: "string" }, reason: { type: "string" } } });
  const reason = values.reason?.trim();

  if (!values.email || !reason) {
    console.error("Usage: pnpm superadmin:end --email old@example.com --reason \"Why\"");
    process.exit(2);
  }

  const { superadmins, notTold } = await endSuperadmin({ email: values.email, reason });
  console.log(`Done. ${values.email} is no longer a superadmin, and is signed out everywhere.`);
  if (notTold.length > 0)
    console.warn(`The notice could not be sent to: ${notTold.join(", ")}`);
  console.log(`Superadmins: ${superadmins.join(", ")}`);
}

main().then(() => process.exit(0), (err) => {
  // A database error's message carries its SQL parameters (CLAUDE.md rule 10).
  console.error("Could not turn the superadmin off:", err instanceof SuperadminError ? err.message : errorLine(err));
  process.exit(1);
});
