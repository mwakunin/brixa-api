# Deployment

What the API needs from Google Cloud before it can run in production. The code refuses to start without the settings marked *required* (`src/env.ts`). Where something depends on the data-residency answer (`SPEC.md` §4, question 1), it says so: the region and the bucket location are not decided yet.

§6 is the other way: everything on one server of its own, such as a VM in a Kenyan data centre, if that answer keeps health data in Kenya.

## 1. Cloud Run service

- **Image:** the `Dockerfile` in this repository. Run migrations as a separate release step from the same image (`node ./dist/src/db/migrate.js`), never at container start. The old revision serves until the new one replaces it, and may fail meanwhile on a table the migrations changed (a column it does not write is now required), so release outside clinic hours.
- **Startup and readiness probe:** an HTTP probe on `/health`. It answers 503 until every database connection works and the role check has passed. The default TCP probe passes as soon as the port opens, and requests would then meet the startup gate's 503.
- **Secrets** come from Secret Manager, never from the image: `BETTER_AUTH_SECRET`, the three database URLs, `REDIS_URL`, `RESEND_API_KEY`.
- **`BETTER_AUTH_SECRET` is not only for signing cookies.** It also encrypts every person's authenticator secret and backup codes. Replaced outright, every member of staff is locked out of two-step sign-in, and all of them must be reset by Brixa support. Changing it takes a code change, to Better Auth's versioned secrets: the new value goes first in the versioned list, which makes it the active one, and the current value must stay as the single `secret` for as long as anything encrypted under it remains, since Better Auth decrypts unversioned data with that value alone, not with the list. The active value also signs every session cookie, so from that deploy the cookies signed with the old one no longer count: plan for every member of staff to sign in again, with their code. Keeping the old value for decrypting does not keep those sessions. Something stays encrypted under it until its owner sets up two-step sign-in again. Test the change on staging first.
- **CPU allocation, to decide when the service is set up.** With request-based billing, Cloud Run may slow an instance's CPU once a response has gone. Two emails can still be sending then, when the provider is slow:
  - the password reset link, which is not awaited, though the request answers only after a fixed 1.5 s;
  - the "password changed" notice, waited for at most 1 s.

  Such a send can arrive late, or be lost if the instance stops. The person can ask again, and a failure that is caught is logged. "CPU always allocated" (instance-based billing) keeps the CPU while the instance runs, so a send is no longer slowed, at a higher cost. It does not make a send certain: Cloud Run can still shut an idle instance down, even with minimum instances set.

| Variable | Production value |
|---|---|
| `NODE_ENV` | `production` (set by the image) |
| `BETTER_AUTH_URL` | The API's HTTPS URL. Cloud Tasks and Cloud Scheduler call it, and identity tokens are minted for its origin |
| `APP_URL` | The staff app's HTTPS origin, on the same site as the API (`app.<domain>` beside `api.<domain>`). On another site, sign-in answers 200 but the browser drops the session cookie, and the person stays on the sign-in page with no message (brixa-web `docs/deployment.md`) |
| `TRUST_PROXY_HOPS` | `1` behind Cloud Run alone |
| `DATABASE_URL`, `APP_DATABASE_URL`, `AUTH_DATABASE_URL` | Three different roles (`db/roles.sql`); TLS is enforced (`src/db/connection.ts`) |
| `REDIS_URL` | Upstash, `rediss://` (TLS required) |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Required |
| `STORAGE_DRIVER`, `STORAGE_BUCKET` | `gcs`, and the bucket in §4 |
| `TASKS_QUEUE`, `TASKS_INVOKER_EMAIL` | The queue and service account in §2 |
| `CREDENTIALS_ENCRYPTION_KEY` | Base64 of 32 random bytes, from Secret Manager: encrypts each facility's Daraja credentials. Losing it means every facility re-enters them |
| `MPESA_ENV` | `sandbox` until the first facility goes live, then `production`. It is one setting for the whole deployment: once it is `production`, every facility's prompts and URL registrations go to Safaricom's live host, so a facility still testing on sandbox credentials stops working. Switch it once, when the first facility goes live, and onboard every later facility with live credentials; test on staging, which keeps `sandbox` |
| `MPESA_CALLBACK_ALLOWED_IPS` | Optional: Safaricom's published callback addresses. Advisory, never used to refuse |
| `AT_USERNAME`, `AT_API_KEY` | Africa's Talking: the platform's one account, both or neither. Until they are set, appointment reminders are skipped as they fall due (`outcome_note` "SMS is not configured"), so set them before the first facility relies on reminders |
| `AT_ENV` | `sandbox` until the account is live, then `production` |
| `AT_SENDER_ID` | Optional: the account's registered sender for facilities without their own (`PUT /superadmin/facilities/{id}/sms-sender`). Unset, Africa's Talking's default sender |

**M-Pesa callback URLs carry a secret.** Each facility's `/webhooks/mpesa/{token}/…` path holds the token that lets a caller post payment confirmations for it. The API never writes it to its own logs (`loggedPath`) or to `gateway_exchanges`, but **Cloud Run's request logs record every request URL**. Add a Cloud Logging exclusion for `httpRequest.requestUrl =~ "/webhooks/mpesa/"` on the `run.googleapis.com/requests` log, or restrict who may read it.

## 2. Background jobs

Every external call is an outbox row, drained by `POST /internal/outbox/drain` (`src/routes/internal.route.ts`). That route accepts only a Google-signed identity token for `TASKS_INVOKER_EMAIL`, minted for the API's origin. The API is public, because the staff app calls it from browsers, so this check, not Cloud Run's IAM, is what keeps the route closed.

1. **Invoker service account**, e.g. `tasks-invoker@PROJECT.iam.gserviceaccount.com`, with no roles of its own. It only identifies the caller. Its email is `TASKS_INVOKER_EMAIL`.
2. **Cloud Tasks queue** in the service's region, e.g. `projects/PROJECT/locations/REGION/queues/outbox`. Its path is `TASKS_QUEUE`. After each commit that queues a job, the API creates one task named `outbox-{jobId}`, so a duplicate is refused.
3. **Cloud Scheduler job**, the sweep, every minute: `POST {BETTER_AUTH_URL}/internal/outbox/drain` with an OIDC token for the invoker account, audience set to the API's origin. It retries backed-off jobs and delivers anything a task missed.
4. **Cloud Scheduler job**, the nightly bed-day run, at 00:15 Africa/Nairobi: `POST {BETTER_AUTH_URL}/internal/jobs/bed-days`, with the same OIDC token and audience. It charges every open admission's nights so far; it is idempotent, so a retry or a second run charges nothing twice.
5. **Cloud Scheduler job**, the daily reconciliation check, at 02:00 Africa/Nairobi: `POST {BETTER_AUTH_URL}/internal/jobs/reconciliation`, same token and audience. It checks every facility's money identities (M2, M3, M4, M-Pesa); a finding stays in `job_failures` until fixed, and is logged as `money identities drifted`, which should alert.

6. **Cloud Scheduler job**, the nightly close of outpatient visits, at 03:00 Africa/Nairobi: `POST {BETTER_AUTH_URL}/internal/jobs/close-visits`, same token and audience. It closes every outpatient visit opened before that day and still open, so yesterday's patients leave the queues; emergency attendances and admissions are left alone. A facility's failure stays in `job_failures` until a later run for it succeeds.

   **Cloud Scheduler job**, the visit that closes itself, every 15 minutes (`*/15 * * * *`, Africa/Nairobi): `POST {BETTER_AUTH_URL}/internal/jobs/finish-visits`, same token and audience. It closes every open outpatient visit with nothing pending (no queue, every test resulted, every service done, nothing owed, and the patient seen or tested). It needs no retries: the next run comes in a quarter of an hour.

   The three nightly jobs (steps 4 to 6) need **retries**: Cloud Scheduler's default is none, so a run that fails as a whole (the database unreachable before any facility is checked) would wait for the next night. Set e.g. `--max-retry-attempts=3 --min-backoff=5m --max-backoff=30m`. All three are idempotent, so a retry repeats nothing.
7. **IAM for the Cloud Run runtime service account:**
   - `roles/cloudtasks.enqueuer` on the queue
   - `roles/iam.serviceAccountUser` on the invoker account, so a task can carry its token
8. **Alerts** (log-based, on the JSON lines the API writes):
   - `jsonPayload.msg = "money identities drifted"`: the daily check found money that does not add up. The line names the facility and the ids; `job_failures` holds each finding until it is fixed.
   - `jsonPayload.msg = "outbox job failed permanently"`: a job will not be retried. The line carries `outboxId`, `facilityId` and `operation`; the row's `last_error` says why.
   - `jsonPayload.msg = "outbox nudge failed; the scheduled sweep will deliver"`: Cloud Tasks could not be reached. Worth a look if it persists.
   - `jsonPayload.msg = "outbox attempt outlived its lease"` (a warning): a call took longer than the worker's 120 s lease, a later attempt took the job, and this one recorded nothing. Harmless once; repeated, it means a provider is slow enough to send twice.
   - `jsonPayload.msg = "job failed for a facility"`: a scheduled job (`job`: `bed_day_accrual`, `reconciliation`, `visit_close` or `visit_finish`) failed for one facility (`facilityId`). Nights the bed-day run could not price are listed in that facility's `job_failures` instead.
   - **A scheduled job that failed as a whole**: `resource.type = "cloud_scheduler_job"` with `severity >= ERROR`, i.e. the attempt got no 2xx from `/internal/jobs/…` even after its retries. Whether the run finished is unknown: a timeout or a lost response can come after the work committed, or while the handler is still running. Facilities whose transaction committed were checked or charged; any others were not. All three jobs are idempotent, so running the job again by hand completes the night without repeating anything.

## 3. Reference data

**ICD-11**, which diagnoses are coded in, is loaded once per environment and again for each new release (`SCHEMA.md` §8, slice 3a):

1. Download WHO's release file: `https://icdcdn.who.int/static/releasefiles/<release>/SimpleTabulation-ICD-11-MMS-en.zip` (2026-01 at the time of writing; WHO publishes one each January).
2. Unzip it and load the `.txt` inside, unmodified, on the owner connection. From the release image, like the migrations (the image has no `tsx`, so `pnpm icd11:load` works only from a checkout with dev dependencies):

   ```sh
   docker run --rm --env-file .env.production -v "$PWD:/data:ro" <image> \
     node ./dist/src/cli/load-icd11.js /data/SimpleTabulation-ICD-11-MMS-en.txt
   ```

   It reports the release and how many codes it loaded and retired. An older release than one already loaded is refused. So is a file cut short (one that never reaches chapter X, which WHO prints last), and one that would retire more than 5% of the codes in use, since the codes missing from it would be taken out of use. A real release retires a few dozen.

Until it has run, diagnoses cannot be recorded: the code search finds nothing. ICD-11 is © WHO 2019, licensed under CC BY-ND 3.0 IGO.

**The drug catalogue**, which prescriptions are written from, is loaded once per environment and again whenever the list changes (`SCHEMA.md` §8, slice 4b). The full procedure, with the review a pharmacist does before production, is in [`docs/drug-catalogue.md`](drug-catalogue.md). The list to fill it is PPB's Generic Products list (`SPEC.md` §2), still to be obtained and converted, so the file is in this system's own CSV format, described in `src/lib/drug-catalogue-load.ts`:

```csv
code,generic_name,strength,form,dose_unit,route,controlled_schedule
PCM-500-TAB,Paracetamol,500 mg,Tablet,tablet,oral,
```

PPB's list comes as a FHIR CodeSystem (`generic-products-cs.json`), naming each product in one string, e.g. `GE10002` "Metformin 500 mg Oral Tablet". `pnpm drugs:convert` (`src/lib/ppb-generics.ts`) turns it into this format and writes a review list beside it, touching no database:

```sh
pnpm drugs:convert generic-products-cs.json drugs.csv drugs-review.csv
```

The review list names what was left out (a route this system does not have, e.g. buccal or intravitreal, or a name it cannot read) and what was kept but needs a pharmacist's eye: an injection with no route (given IV), a vitamin dosed in mg, an inhaler given by mouth, a product listed twice. The guide's copy of 2026-08 converts to 3,004 drugs, 15 left out and 286 to check. Controlled schedules are not in PPB's list; fill them in from the Pharmacy and Poisons Act before loading. Then load the file:

```sh
docker run --rm --env-file .env.production -v "$PWD:/data:ro" <image> \
  node ./dist/src/cli/load-drug-catalogue.js /data/drugs.csv
```

It reports how many drugs it loaded and retired. A drug the file no longer has is retired, never deleted. A file with a bad row is refused whole, and so is one that would retire more than a tenth of the drugs in use (or more than 20, whichever is larger). `src/test/fixtures/drug-catalogue-sample.csv` is a ten-drug sample for development and tests only, not a list to prescribe from. Until a list is loaded, nothing can be prescribed.

## 4. File storage

One bucket per environment (`STORAGE_BUCKET`). **Its location cannot be changed after creation, so create it only once the residency answer is in.**

- Uniform bucket-level access, and public access prevention **enforced**
- Object versioning on, and soft delete on
- Data Access audit logs enabled for Cloud Storage (they are off by default)
- The runtime service account holds `roles/storage.objectAdmin` on this bucket only
- The runtime service account holds `roles/iam.serviceAccountTokenCreator` **on itself**: signed URLs are signed through IAM `signBlob`, so no key file exists anywhere

Object keys are `tenants/{facilityId}/.../{uuid}` and name ids only (`src/lib/storage.ts`).

## 5. Database

- PostgreSQL on the host the residency answer chooses (`SPEC.md` §4, question 4), with production and staging on the same kind of host.
- Run `db/roles.sql` once as an administrator, replacing the passwords in the same run (the recipe is in the file).
- The owner role needs `BYPASSRLS` on a managed host. Run the RLS tests against the production host before real data goes in (`CLAUDE.md` §4).

## 6. A server of its own

One VM runs the staff app, the API, PostgreSQL, Redis, Garage (S3-compatible file storage) and Caddy (HTTPS). It is for a Kenyan data centre, where there is no Cloud Tasks, Cloud Scheduler or Cloud Storage. Its files are in `deploy/vm/`. The rest of this document still holds wherever it does not name Google: migrations as a release step, `BETTER_AUTH_SECRET` (§1), the M-Pesa and Africa's Talking settings, the alert messages (§2), reference data (§3) and the roles (§5).

| Service | Listens on | Holds |
|---|---|---|
| Caddy | 80 and 443, the only ports open to the internet | Certificates, from Let's Encrypt |
| Staff app (`brixa-web`) | 127.0.0.1:3000 | Nothing |
| API | 127.0.0.1:9999 | Nothing |
| PostgreSQL 16, with pgBackRest | 127.0.0.1:5432 | Every record |
| Redis 7 | 127.0.0.1:6379 | Rate-limit counters and sign-in locks |
| Garage 2.1 | 127.0.0.1:3900 (S3), 3901, 3903 | Patient files |

Every container shares the host's network and publishes no port, so the host's firewall decides what is reachable: allow 80 and 443, and SSH from the administrators' addresses only.

**What changes from Cloud Run:**
- **`JOBS_DRIVER=local`.** The API drains the outbox right after each commit that queues a job, and sweeps it every minute in its own process. The internal routes are not served at all, and `TASKS_QUEUE` and `TASKS_INVOKER_EMAIL` are not needed.
- **The scheduled jobs are systemd timers.** Each `brixa-job@<name>.timer` runs `run-job <name>` in the running API container, at the times in §2, on Nairobi time. `run-job` retries a nightly job after 5 and 15 minutes. A night missed while the VM was down runs when it is back (`Persistent=true`).
- **`STORAGE_DRIVER=s3`, with Garage.** Garage keeps no versions of an object and ignores "don't overwrite" (`If-None-Match`). Nothing is overwritten all the same: the API asks whether a key is taken before it writes, and every key ends in a fresh UUID. The history §4 asks of versioning comes from the off-site copy ("Backups").
- **Plain connections on this machine.** PostgreSQL and Redis are reached on 127.0.0.1 without TLS, which production allows only on this machine. Anything on another machine must still use TLS.
- **`HOST=127.0.0.1`, `TRUST_PROXY_HOPS=1`, `TRUSTED_PROXY_IPS=127.0.0.1`.** Caddy replaces any `X-Forwarded-For` a caller sends with the caller's own address, so the rate limits count the real caller.
- **Secrets** live in `/etc/brixa`, readable by root alone, in place of Secret Manager ("Secrets").
- **PostgreSQL asks for a password over TCP.** The image trusts every connection to 127.0.0.1 by default, and on the host's network that is every process on the VM, the staff app's included. `compose.yaml` turns that off when the database is first made.

### First installation

The commands use one shorthand:

```sh
alias dc='docker compose --env-file /etc/brixa/compose.env -f /opt/brixa/compose.yaml'
```

1. **The VM:** a current Ubuntu LTS, with Docker Engine and its Compose plugin, and rclone. Point `app.<domain>` and `api.<domain>` at it, and set the firewall as above.
2. **The files,** from a checkout of this repository:

   ```sh
   install -d -m 700 /etc/brixa /opt/brixa
   cp deploy/vm/compose.yaml deploy/vm/Caddyfile deploy/vm/backup.sh /opt/brixa/
   cp deploy/vm/systemd/* /etc/systemd/system/
   cp deploy/vm/api.env.example /etc/brixa/api.env
   cp deploy/vm/compose.env.example /etc/brixa/compose.env
   cp deploy/vm/garage.toml.example /etc/brixa/garage.toml
   cp deploy/vm/pgbackrest.conf.example /etc/brixa/pgbackrest.conf
   chmod 600 /etc/brixa/*
   # The database container reads it as its postgres user.
   chown 999:999 /etc/brixa/pgbackrest.conf
   ```

   Fill in `compose.env`, `garage.toml` and `pgbackrest.conf` ("Backups"). In `api.env`, fill in everything but the storage keys and the two role passwords, which come in steps 5 and 6. `DATABASE_URL` takes `POSTGRES_PASSWORD`.
3. **The images,** from GitHub's container registry. Each repository's **Images** workflow builds its images when a release is tagged (`git tag v1.2.3 && git push origin v1.2.3`): this one the API and the database (`brixa-api`, `brixa-postgres`), brixa-web the staff app (`brixa-web`). Tag both repositories with the same number. brixa-web builds only once its repository variable `NEXT_PUBLIC_API_URL` is set to `https://api.<domain>` (its `docs/deployment.md`).
   - After the first push, check in each package's settings on GitHub that it is **private**.
   - On the VM, sign in to the registry once, with a personal access token (classic) that has only `read:packages`: `docker login ghcr.io -u <owner>`.
   - Set the three images in `compose.env`, with the release's number.
4. **The stores, and the database's backup:** `dc up -d --wait postgres redis garage`, which returns once PostgreSQL takes connections. Then make the backup's stanza in the bucket, and check that a change reaches it:

   ```sh
   dc exec -T -u postgres postgres pgbackrest --stanza=brixa stanza-create
   dc exec -T -u postgres postgres pgbackrest --stanza=brixa check
   ```
5. **Garage's bucket and keys.** Give the store the disk space it may use, then make one key for the API and a read-only one for the backups:

   ```sh
   dc exec garage /garage status        # the node's ID
   dc exec garage /garage layout assign -z dc1 -c 200G <node ID>
   dc exec garage /garage layout apply --version 1
   dc exec garage /garage bucket create brixa-files
   dc exec garage /garage key create brixa-api
   dc exec garage /garage bucket allow --read --write brixa-files --key brixa-api
   dc exec garage /garage key create brixa-backup
   dc exec garage /garage bucket allow --read brixa-files --key brixa-backup
   ```

   The `brixa-api` key's ID and secret go in `api.env`, as `STORAGE_S3_ACCESS_KEY_ID` and `STORAGE_S3_SECRET_ACCESS_KEY`. The `brixa-backup` key goes in rclone's `garage` remote ("Backups").
6. **The roles** (`db/roles.sql`), with new passwords in the same transaction. Hex needs no escaping in a URL:

   ```sh
   APP_PW=$(openssl rand -hex 24); AUTH_PW=$(openssl rand -hex 24)
   { cat db/roles.sql
     echo "ALTER ROLE hospital_app PASSWORD '$APP_PW';"
     echo "ALTER ROLE hospital_auth PASSWORD '$AUTH_PW';"
   } | dc exec -T postgres psql -U hospital -d hospital --single-transaction -v ON_ERROR_STOP=1
   ```

   They go in `api.env`, in `APP_DATABASE_URL` and `AUTH_DATABASE_URL`. The owner, `hospital`, is a superuser here, so it bypasses row-level security as `db/roles.sql` requires.
7. **The migrations:** `dc run --rm api node ./dist/src/db/migrate.js`.
8. **Reference data,** as §3 says, with `dc run --rm -v "$PWD:/data:ro" api` in place of `docker run --rm --env-file .env.production -v "$PWD:/data:ro" <image>`.
9. **The first superadmin:** `dc run --rm api node ./dist/src/cli/create-superadmin.js --email <email> --name "<name>"`. It prints the password once.
   - **One for each person,** never shared, at an address on your own domain that will be kept.
   - **To change a superadmin's email:** `dc run --rm api node ./dist/src/cli/change-superadmin-email.js --email <old> --to <new>`. The password and authenticator stay the same, every device is signed out, and both addresses are emailed. The change stands even if an email fails: the command then names each address it could not reach, so tell that person yourself.
   - **To turn one off,** such as someone who has left: `dc run --rm api node ./dist/src/cli/end-superadmin.js --email <email> --reason "<why>"`. This ends their superadmin access and signs them out everywhere, and they are emailed (if that fails, the command says so: tell them yourself). It does not close their account: they can still sign in, and keep any work they have at a hospital. If that should end too, the hospital's administrator ends it, on Staff. The last superadmin cannot be turned off. No command turns one back on: create another, with a different email.
   - Both are kept in the sign-in log, which cannot say who ran them, only that it was done on the server.
10. **Everything else:** `dc up -d`. Caddy gets the certificates on the first request. Check `curl -fsS https://api.<domain>/health`, then sign in to `https://app.<domain>`.
11. **The timers:**

    ```sh
    systemctl daemon-reload
    systemctl enable --now brixa-backup.timer brixa-pgbackrest@full.timer brixa-pgbackrest@diff.timer \
      brixa-job@bed-days.timer brixa-job@reconciliation.timer brixa-job@close-visits.timer brixa-job@finish-visits.timer
    systemctl list-timers 'brixa*'
    systemctl start brixa-pgbackrest@full.service    # the first full backup, now
    ```

### Updating

1. Tag the release in both repositories, wait for their **Images** workflows, and set the new number in `compose.env`'s three images. Then `dc pull`.
2. If the release changes `deploy/vm/`, copy the changed files again, and only those, never the examples:

   ```sh
   cp deploy/vm/compose.yaml deploy/vm/Caddyfile deploy/vm/backup.sh /opt/brixa/
   cp deploy/vm/systemd/* /etc/systemd/system/ && systemctl daemon-reload
   ```

   The settings in `/etc/brixa` are this VM's own, with its secrets and the tags set in step 1, so an example is never copied over one. When a release adds a setting, its notes name it, and it is added to the file by hand.

   If the `Caddyfile` changed, recreate Caddy now, before the API stops: `dc up -d --force-recreate caddy`. Caddy reads its file only when it starts, and step 4 does not restart it for a changed file. Recreated first, it already filters its log by the new file while step 3 has the API down, when it logs each request it cannot pass on, a search's included. It has no admin API to reload through, because on the host's network any process on the VM could use one to change where traffic goes.
3. Stop the API, then migrate with the new image: `dc stop api && dc run --rm api node ./dist/src/db/migrate.js`. The running API is the old release, which may not write what the migrated tables need (a column they now require), and the migrations hold the tables they change locked until the last one ends. A job that falls due meanwhile waits up to five minutes for the API to be back, as after a reboot, and otherwise fails, to be run again by hand (§6's alerts).
4. `dc up -d`. It starts the API with its new image, and restarts every other service whose image or settings changed. The database's image is built with each release, so a release may restart PostgreSQL too, on a newer minor version. The API and the app restart in seconds. On one VM, from step 3 to here is a short outage, so release outside clinic hours.
5. If `garage.toml` changed: `dc up -d --force-recreate garage`. Garage, like Caddy, reads its file only when it starts, and step 4 does not restart it for a changed file.

### Backups

Two copies, both off the VM, at a second location in Kenya:

- **pgBackRest, all the time.** PostgreSQL hands each finished segment of its write-ahead log to pgBackRest, which encrypts it and sends it to a bucket there. A quiet database still closes a segment every minute (`archive_timeout`), so **a lost disk loses about a minute** of records, as long as archiving keeps up: PostgreSQL does not wait for the bucket, so while archiving fails (the alert below), what was written since stays on the VM alone. On top of that, a full backup every Sunday night and the changes since it on the other nights, at 02:30 in Nairobi (`brixa-pgbackrest@full.timer`, `brixa-pgbackrest@diff.timer`). It keeps two full backups and everything since the older one, so the database can be restored **to any moment** of the last one to two weeks.
- **`backup.sh`, nightly** at 01:30 (`brixa-backup.timer`). It dumps the database with `pg_dump`, keeps 14 days of dumps on the VM, and copies the dumps and the patient files there with `rclone sync`. The dump is a second copy that needs nothing of pgBackRest to read. The files are copied only by this.

**pgBackRest** reads `/etc/brixa/pgbackrest.conf` (`pgbackrest.conf.example`): the bucket, its key, and the passphrase it encrypts with. Give the repository a path of its own in the bucket, beside rclone's. Everything is encrypted before it leaves the VM. The passphrase cannot be changed once the stanza is made. `dc exec -T -u postgres postgres pgbackrest info` lists the backups it holds and the oldest moment it can restore to.

**rclone** needs two remotes, named in the script:
- `garage`: this VM's store at `http://127.0.0.1:3900`, with the `brixa-backup` key.
- `offsite`: a `crypt` remote over an S3-compatible bucket at the second location, with versioning on. What leaves the VM is then encrypted, and versioning keeps a deleted or changed file. Keep the crypt passwords with the other secrets: without them, no backup can be read.

**Changing the database image or `pgbackrest.conf`:** run `deploy/vm/test-pgbackrest.sh` on any machine with Docker first. It builds the image, archives, backs up, and restores to a moment between two rows written, then checks that only the first is there. It writes its own settings, close to the example's but with a folder for the bucket, so a change to the conf is made in the script too.

**A restore drill,** before go-live and every quarter after, on a spare VM. It restores the database to a moment, as after a mistake found the next morning:
1. Install steps 1 to 5, with these differences:
   - `BETTER_AUTH_SECRET` and `CREDENTIALS_ENCRYPTION_KEY` in `api.env` are the saved ones ("Secrets"), never new ones. The database's two-step sign-in secrets and Daraja credentials are encrypted under them, and nothing else can read them.
   - `pgbackrest.conf` is the saved one, but with a key for the bucket that **may only read**, made for the drill.
   - **In this VM's `/opt/brixa/compose.yaml`, `archive_mode=off`,** before step 4. The restored database must never write to the live database's backups.
   - In step 4, skip `stanza-create` and `check`: the stanza is the live one's.
2. Restore the database to a moment, with the database stopped:

   ```sh
   dc stop postgres
   dc run --rm --no-deps -u postgres --entrypoint pgbackrest postgres --stanza=brixa --delta \
     --type=time "--target=2027-03-14 09:30:00+03" --target-action=promote restore
   dc up -d postgres
   # It takes read-only connections while it replays the archive: wait until it is promoted.
   until [ "$(dc exec -T postgres psql -U hospital -d hospital -tAc 'select pg_is_in_recovery()' 2>/dev/null)" = f ]; do sleep 5; done
   ```

   Leave out `--type`, `--target` and `--target-action` for the latest moment.
3. The restored database has the live one's roles, with their passwords. Give the three roles this VM's: `POSTGRES_PASSWORD` from `compose.env`, and two new ones made as in step 6 and set in `api.env`. Over the socket, which needs no password:

   ```sh
   { echo "ALTER ROLE hospital PASSWORD '<POSTGRES_PASSWORD>';"
     echo "ALTER ROLE hospital_app PASSWORD '<APP_PW>';"
     echo "ALTER ROLE hospital_auth PASSWORD '<AUTH_PW>';"
   } | dc exec -T postgres psql -U hospital -d hospital -v ON_ERROR_STOP=1
   ```
4. Copy the files back. They come back as of the last night's copy, not the moment chosen: a document added since then has its record but not its file. The `brixa-backup` key may only read, so make a key for the restore alone, add it to rclone as a remote named `restore` (as `garage` is), and delete it once the copy is done:

   ```sh
   dc exec garage /garage key create brixa-restore
   dc exec garage /garage bucket allow --read --write brixa-files --key brixa-restore
   rclone copy offsite:brixa-backups/files restore:brixa-files
   dc exec garage /garage key delete --yes brixa-restore
   ```

5. Migrate with this VM's image (step 7): it may be newer than the backup, and the API does not migrate when it starts. Then steps 10 and 11, leaving out `brixa-backup.timer`, the `brixa-pgbackrest@` timers and the first full backup: `backup.sh` would `rclone sync` the drill's files over the live offsite copy. Sign in, and open a patient's document and a record written just before the moment chosen.

**Losing the VM** is the same restore on a new one. First make sure the old VM cannot start again (stop it at the provider, keeping its disk) and delete its bucket key, so two databases never write to one stanza. Delete the old VM only once the new one is checked: if its disk can still be read, the last records not yet archived are on it. Then the new VM has the live settings: `archive_mode=on`, a new read-and-write key for the bucket, and every timer. Its archive then carries on in the same stanza, on a new timeline. Take a full backup once it is up (`systemctl start brixa-pgbackrest@full.service`).

**From a dump**, if pgBackRest's backups cannot be read: to pgBackRest the database loaded from a dump is a new one, which the old stanza refuses. So give `pgbackrest.conf` a new `repo1-path` (the old one stays as it is) and run install step 4 as written. If the bucket cannot take it, set `archive_mode=off` as the drill does, skip `stanza-create` and `check`, and bring the clinic back on the nightly dump alone; turn archiving on and make the stanza as soon as a bucket can take it. Then, in place of steps 2 and 3, run step 6 (the dump grants to its roles), then `dc exec -T postgres pg_restore -U hospital -d hospital --exit-on-error < hospital-<stamp>.dump` into the new, empty database. Up to a day is lost. Take a full backup once it is up.

### Logs and alerts

Every container, every job and the backup log to journald, which rotates them. For example, `journalctl CONTAINER_NAME=brixa-api-1 -f`, or `journalctl -u 'brixa-job@*'`. Ship them to a log service that can alert on a JSON field. The API's lines name ids, never patient data.

The alerts are §2's messages, and these:
- **A scheduled job that did not run or failed:** any `brixa-job@<name>.service` that ends failed, which the log service sees in the unit's own journal lines, as for the backup. It covers `scheduled job failed as a whole`, from `run-job`, and a run that never started because the API container did not come back after a reboot. `systemctl --failed` lists them. It takes the place of §2's Cloud Scheduler alert, and says the same: run it again by hand with `systemctl start brixa-job@<name>.service`, which repeats nothing.
- **The sweep failing:** `outbox sweep failed; the next one will try again`, if it persists. The sweep waits, as requests do, until the roles are verified (§1). Here, `outbox nudge failed; the scheduled sweep will deliver` means a drain after a commit failed, and the minute's sweep delivers instead.
- **The backup failing:** `brixa-backup.service` or a `brixa-pgbackrest@<full|diff>.service` failed.
- **Archiving failing:** `archive-push` errors in the database container's log (`journalctl CONTAINER_NAME=brixa-postgres-1`), or `failed_count` rising in `select * from pg_stat_archiver`. Until it is fixed, nothing new reaches the bucket, and the write-ahead log piles up on the VM's disk until the database stops taking writes, so fix it the same day (the bucket, its key, the network). It catches up by itself: `pgbackrest check` passes and `last_archived_time` in `pg_stat_archiver` is a minute old again.
- **The service down:** an uptime check from outside the VM on `https://api.<domain>/health` and `https://app.<domain>`.
- **The disk filling:** less than 20% free.

**The M-Pesa callback secret.** Caddy writes no access log, and the API leaves the token out of its own. Caddy's error log does record the request when the API cannot be reached, so the `Caddyfile` replaces the token there with `REDACTED`, and the whole query too: a search's carries what was typed, often a patient's name or phone (`/patients?REDACTED`). If an access log is ever turned on in the `Caddyfile`, filter `request>uri` the same way first (§1).

### Secrets

`/etc/brixa` holds every secret, readable by root alone. Keep a copy off the VM, somewhere the owner controls:
- `BETTER_AUTH_SECRET` and `CREDENTIALS_ENCRYPTION_KEY` above all. Losing them locks every member of staff out of two-step sign-in, and every facility must enter its Daraja credentials again (§1).
- The rclone crypt passwords and pgBackRest's `repo1-cipher-pass`, without which no backup can be read, and the keys of the backup buckets.

The database passwords and Garage's keys can be set again on the VM if lost.

### Upkeep

- Security updates for the OS and Docker, applied automatically, with reboots outside clinic hours.
- The Redis, Garage and Caddy images are pinned in `compose.yaml`, and PostgreSQL's major version in `deploy/vm/postgres/Dockerfile`. Move them on deliberately. A new PostgreSQL major version is a dump and a restore, and a new pgBackRest stanza.
- One VM is one point of failure, with no second instance to take over. The restore drill is the plan for losing it.
- **Staging** is the same setup on a smaller VM, with its own domain and `MPESA_ENV=sandbox`.
