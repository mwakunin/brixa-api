/* eslint-disable no-console */
import { seedDevelopment } from "@/dev/seed";
import { errorLine } from "@/lib/error-summary";

/**
 * Seeds the development database with a made-up hospital at work:
 *
 *   pnpm db:seed
 *   pnpm db:seed --test-day    four more patients at each step (eight at triage), for the timed test
 *
 * Refuses production, a database not on this machine, email or SMS
 * credentials, and a database seeded already (`src/dev/seed.ts`).
 *
 * It drives the API in this process, signing in a dozen made-up staff one
 * after another. Each request it writes names its own forwarded address, and
 * the script runs with `TRUST_PROXY_HOPS=1` and no `TRUSTED_PROXY_IPS`
 * (package.json): this process alone trusts that header, from any peer, as
 * in-process requests have no socket address. The per-address sign-in limits
 * then see many callers rather than one.
 */
async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter(a => a !== "--test-day");
  if (unknown.length > 0)
    throw new Error(`Unknown: ${unknown.join(" ")}. The one option is --test-day.`);
  const seeded = await seedDevelopment({ testDay: args.includes("--test-day") });
  console.log(`Seeded ${seeded.staff.length} members of staff at Sample Hospital. Every password: ${seeded.password}`);
  if (args.includes("--test-day"))
    console.log("With four more patients at each step of a visit, and eight at triage, for the timed test (brixa-web docs/timed-test.md).");
  console.log("Every sign-in also asks for a code: `pnpm dev:code` prints it.");
  for (const member of seeded.staff)
    console.log(`  ${member.desk.padEnd(14)} ${member.email.padEnd(36)} ${member.name}`);
}

main().then(() => process.exit(0), (err) => {
  // A database error's message carries its SQL parameters (CLAUDE.md rule 10).
  console.error("Could not seed:", errorLine(err));
  process.exit(1);
});
