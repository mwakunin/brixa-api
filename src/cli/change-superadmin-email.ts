/* eslint-disable no-console */
import { parseArgs } from "node:util";
import { z } from "zod";

import { errorLine } from "@/lib/error-summary";
import { changeSuperadminEmail, SuperadminError } from "@/lib/superadmins";

/**
 * Changes a platform superadmin's email.
 *
 *   pnpm superadmin:change-email --email old@example.com --to new@example.com
 *
 * Their password and authenticator stay the same; every device is signed
 * out. Run with the target environment's .env (or env vars): it writes to
 * that database.
 */
async function main() {
  const { values } = parseArgs({ options: { email: { type: "string" }, to: { type: "string" } } });
  const newEmail = z.email().max(254).safeParse(values.to?.trim());

  if (!values.email || !newEmail.success) {
    console.error("Usage: pnpm superadmin:change-email --email old@example.com --to new@example.com");
    process.exit(2);
  }

  const { superadmins, notTold } = await changeSuperadminEmail({ email: values.email, newEmail: newEmail.data });
  console.log(`Done. They now sign in as ${newEmail.data.toLowerCase()}, with the same password and authenticator app.`);
  if (notTold.length > 0)
    console.warn(`The notice could not be sent to: ${notTold.join(", ")}`);
  console.log(`Superadmins: ${superadmins.join(", ")}`);
}

main().then(() => process.exit(0), (err) => {
  // A database error's message carries its SQL parameters (CLAUDE.md rule 10).
  console.error("Could not change the email:", err instanceof SuperadminError ? err.message : errorLine(err));
  process.exit(1);
});
