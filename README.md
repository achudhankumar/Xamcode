# XamCode AI

Turn a boring lecture PDF into an interactive visual tutor: animated unit-by-unit lessons, AURA (the document-grounded AI tutor with diagram recipes), quiz + Vaathiyar modes, flashcards, a formula bank, and a personal library — all in the browser, powered by a Node.js server with strict structured-output schema validation.

## Dependencies

The project previously targeted zero external runtime dependencies. As of Phase 3 (Structured AI Generation Pipeline), the runtime dependencies are:
- **`zod`** (`^4.x`): Runtime contract validation for AI generation outputs (outlines, topics, 8 Vaathiyar modes, quiz verification, lexical quote matching).
- **`pdfjs-dist`** (`^3.x` legacy build): Per-page text extraction from uploaded PDFs with sparse-text detection for OCR tagging candidate flags.
- *(Note: `pdf-parse` has been completely removed as per-page extraction is handled directly by `pdfjs-dist`)*.

A public **Build-in-Public dashboard** lives at `/build`: weighted development progress, roadmap, changelog feed, ideas board with voting, community chat, launch countdown, and waitlist. Same server, same store, no separate database.

## Prerequisites

- Node.js 18+ (`node --version`)
- npm 9+ (ships with Node)
- A Gemini API key (free tier works) — https://aistudio.google.com
- Optional: Groq / OpenRouter / Experiential Labs keys for failover

## Quick start (local)

```bash
git clone https://github.com/achudhankumar/Xamcode.git
cd Xamcode
cp .env.example .env        # then put your GEMINI_API_KEY in .env
npm start                   # serves the app on http://127.0.0.1:4173
```

Open `http://127.0.0.1:4173` for the study app, `http://127.0.0.1:4173/build` for the public dashboard.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Start the server (production bind when `NODE_ENV=production`, else localhost) |
| `npm run check` | Syntax-check `server.js` + all `bip/*.js` modules |
| `npm test` | Full offline unit suite (no API keys, no quota spent; includes offline schema plumbing) |
| `npm run test:offline` | Fast offline extraction, schema validation, and rendering plumbing test |
| `npm run eval:live` | Real-world generation quality evaluation with live Gemini API across `fixtures/real/` (manual only, spends quota, not in CI) |
| `npm run test:e2e` | Live E2E through the real pipeline — **spends one real Gemini generation** (manual only, not in CI) |
| `npm run test:smoke` | Journey smoke: serves the app, checks assets reach the browser |
| `npm run test:wiring` / `test:bunq` | AURA visual engine + studio-chrome wiring checks |
| Individual suites | `test:providers test:aura test:fidelity test:quiz test:content test:sections test:diagrams test:mermaid test:journey test:markup test:jobs test:jobs-http test:topics test:chunks test:render test:allowance test:bip test:bip-smoke` |

CI (`.github/workflows/ci.yml`) runs `npm ci` → `npm run check` → `npm test` on pushes/PRs to `main`.

## Environment

Copy `.env.example` to `.env`. Every variable is documented there with safe placeholders. The essentials:

- `GEMINI_API_KEY` (required) — extra keys via `GEMINI_API_KEY_2.._9` or `GEMINI_API_KEYS=a,b,c` multiply free quota
- `PORT` (default 4173), `NODE_ENV`, `PDF_GENERATIONS_PER_DAY` (default 5)
- Failover providers: `GROQ_*`, `OPENROUTER_*`, `EXPLABS_*`, `OPENAI_*` (+ `ENABLE_OPENAI_FAILOVER=1`)
- Build-in-Public (all server-only, optional for local dev): `BIP_ADMIN_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `BIP_INGEST_TOKEN`, `BIP_SESSION_SECRET`, `BIP_DATA_DIR`

Never commit `.env`. `bip-data/`, quota files, caches, and logs are git-ignored.

## Project structure

```
server.js              # zero-dependency HTTP server + PDF/AI pipeline
XamCode.html           # study app shell
js/ css/               # frontend
aura-visuals/          # AURA diagram engine
bip/                   # Build-in-Public backend (util, store, progress, events, community, admin, routes)
build.html             # Build-in-Public dashboard (vanilla HTML/CSS/JS)
bip-data/              # JSON store (git-ignored; tests use temp dirs)
test-*.js              # offline suites + manual live tests
.github/workflows/ci.yml
docs/                  # SETUP, TESTING, DEPLOYMENT, ARCHITECTURE, BUILD-IN-PUBLIC, ...
## Build pipeline (Build-in-Public dashboard)

`build.html` is assembled from source parts in `build-parts/` and is NOT edited directly.

| File / Step | Purpose |
| --- | --- |
| `build-parts/p01.txt` – `p13.txt` | Semantic parts of the HTML shell (head, CSS, sections, JS) |
| `build-parts/concat.js` | Joins the parts into `build.html`, reports duplicate IDs and missing IDs |
| `build-parts/syncheck.js` | Optional node syntax check for the assembled inline script |

Workflow:

```bash
# 1. edit the .txt parts (or keep build.new.html as the staged target)
# 2. rebuild
node build-parts/concat.js
# 3. syntax-check the inlined script
node build-parts/syncheck.js
# 4. validate render + security
node test-bip-render.js
node test-bip-security.js
```

The concat step blocks on `DUP_IDS` or `MISSING` reports before writing `build.html`.
Intermediate and generated files (`build.new.html`, `tmp-*.html`, `tmp-audit.js`,
`build.html`) are git-ignored; commit the `build-parts/` source parts instead.
```

## Docs

- `docs/SETUP.md` — step-by-step local setup + troubleshooting
- `docs/TESTING.md` — what each suite covers, how to run, what costs quota
- `docs/deployment.md` — Render deploy, env vars, rollback, domain/HTTPS
- `docs/architecture.md` — how the pieces fit
- `docs/BUILD-IN-PUBLIC.md` — dashboard design, API, webhook setup
- `docs/ROADMAP.md` — project roadmap & status tracker


### Experimental staged PDF studies (v2.0)

The existing PDF and provider routes remain available. The staged flow is disabled unless `XAMCODE_STAGED_STUDY_DIR` is an absolute path. For local testing use a dedicated writable directory outside the repository and configure Gemini privately. The staged path uses the first configured Gemini key and model through the existing request transport and accounting. It does not enable automatic cross-provider fallback or alter NVIDIA availability.

`/api/staged-studies` supports a CSRF-protected PDF submission and reads for the current server session. A document can be opened, retried, or deleted at its ID, and topic generation is requested at `/<id>/lessons`. The upload dialog exposes the opt-in and the session's saved staged studies when the API is configured. A persisted generating state appears as interrupted after a restart and requires an explicit retry. Only page-aware extracted text, the syllabus, and generation results are written. Original PDFs are not retained. Deletion removes the record and source together, and returns a conflict while generation is active.

Use one server process per storage directory. An ephemeral Render filesystem does not provide persistent storage. For a deployment, provision a private persistent volume or implement a transactional store adapter before activating the feature. Set access permissions, retention, and operator deletion procedures before storing real learner uploads. The legacy v2.0 sign-in endpoint creates unverified demo sessions. These sessions cannot access staged studies.

#### Verified staged-study sign-in

Configure a Supabase Auth project with email OTP enabled, an email template that delivers the numeric code, and the intended users enrolled. Configure `XAMCODE_VERIFIED_AUTH_URL` with the project's HTTPS origin, `XAMCODE_VERIFIED_AUTH_KEY` with its publishable or anon key (never the service-role key), and `XAMCODE_VERIFIED_AUTH_ORIGIN` with the exact XAMCODE origin. HTTP is accepted only for local loopback outside production. The staged feature requires both this configuration and the configured study directory.

The server exchanges the email code directly with Supabase, accepts only a confirmed non-anonymous identity, and derives the study owner from the provider origin and verified provider user ID. The browser receives an HttpOnly application session cookie (Secure and host-prefixed over HTTPS), no provider tokens. Staged requests require the corresponding CSRF token and mutations require the configured origin. App sessions are revoked at sign-out, expire after eight hours, and require a new verified sign-in after a process restart. Study source, lesson data, and quiz answers are restored from the persistent directory after that sign-in.

Legacy studies are intentionally unclaimed. Export or retain them in the original browser, and reupload the original PDF after verified sign-in to create an owned copy. For records without a provable stable owner, operators must not rekey them by matching email. The study deletion control removes the extracted source, lessons, and quiz progress together. Account deletion at the identity provider is separate: complete user study deletion before removing the provider identity, or use an authorized server-side deletion procedure. End-to-end production verification, managed retention and a private persistent volume are required before public release. Production additionally defaults to disabled; leave `XAMCODE_STAGED_PUBLIC_RELEASE` unset until release is authorized.


Run `node --test tests/staged-studies.test.js` for isolation, interrupted outline recovery, topic deduplication, caching, deletion, and source-review checks.

### Private staging validation

1. Use an authorized private Supabase test project. Enable email OTP, set the email template to include the numeric token, and enroll two test identities. Set the verified-auth URL, publishable key and exact application origin in local environment variables or a private host secret store. Do not share secrets in chat.
2. Apply only `supabase/migrations/20261130000000_staged_studies.sql` to the test database. Set `XAMCODE_STAGED_DB_URL` to that project's HTTPS origin and `XAMCODE_STAGED_DB_SERVICE_KEY` to its server-only secret key (or legacy service-role JWT). The new table has RLS enabled with no browser policies and browser grants removed. Check that anon and authenticated client keys receive no access. Keep the existing file store unchanged during the test. Selecting the cloud backend does not copy or reassign existing data. Roll back by unsetting the cloud variables and restoring the prior backend, without dropping either store.
3. Leave `XAMCODE_STAGED_PUBLIC_RELEASE` unset. Run the app locally with the private project. Verify OTP delivery, wrong/expired/replayed codes, logout, and recovery as A. Verify B cannot list, read, update, generate from, or delete A's studies. Restart the app, sign back in, and confirm the same source, syllabus, lesson, and quiz progress are available.
4. Before any live AI calls, obtain an approved cost ceiling. For the first comparison use the same small DBMS excerpt and one topic, using at most three requests per provider (outline, content, practice) and no retries. Set `XAMCODE_STAGED_AI_PROVIDER` to `gemini` or `nvidia` between independent runs. For Gemini set an available model in the first configured slot. For NVIDIA set `NVIDIA_API_KEY` and the exact hosted `NVIDIA_MODEL`; verify it supports the bounded text input and 8,192 output tokens. The staged route does not rotate or auto-fallback. Record elapsed time, tokens where reported, matched source headings, correct physical-page citations, concept and quiz completeness, and HTTP errors. Review the results against the source separately from the adapter check.
5. Adopt a written retention window before accepting real uploads. A user can delete a complete study and its source together; no original PDF is stored. For a private test clean up test rows and backups on the project's retention schedule. The table's `updated_at` supports operator-managed expiration. Keep the feature off in production until access, recovery and retention are verified.

A five-minute database lease and revision checks prevent simultaneous workers from generating the same topic or overwriting a newer result. An interrupted database job becomes retryable after the lease expires. A provider may have accepted work before a timeout or crash; an explicit later retry can incur another charge. There is no guarantee of exactly-once provider billing. Use one app instance for private validation until distributed sessions and account-wide quotas are configured. Page references are physical pages within the uploaded PDF. A standalone split PDF does not carry a verified original-page offset.

Local checks use the actual HTTP, extraction and rendering code with mocked provider responses. Run `node --test tests/staged-cloud-store.test.js tests/staged-studies.test.js tests/verified-study-recovery.test.js`. Run again with `XAMCODE_TEST_NVIDIA=true` for the NVIDIA contract or `XAMCODE_TEST_EDGE=true` with Playwright and Edge installed for browser coverage.

### Introductory plan preview and cloud allowances

The pricing view reads the versioned catalog in `js/plan-catalog.js`. Normal includes 5 PDFs, 10 topic lesson packages, and a proposed 20 provider-backed AURA questions per calendar month. Pro (INR 199), Plus (INR 399), and Premium (INR 799) are previews. Checkout and paid entitlements are disabled. The legacy page-based billing/referral modules are not used by staged studies. They must not be activated as an alternate entitlement system.

For cloud-backed staged studies, apply `supabase/migrations/20261130010000_staged_usage.sql` after the staged record migration. PDF and lesson writes reserve and complete a Normal allowance in the same database transaction as their study record. A reservation in progress counts against the allowance, failures release it, and reading cached content creates no event. Allowances are counted in UTC calendar months. Existing study records remain readable and are not retroactively billed; local file storage is for testing and does not enforce paid or cloud quotas. The RPC and the ledger are private to the server role. The separate private validation flags below control referrals and sandbox paid-period testing.

Long PDFs are sent as ordered, bounded sections, without dropping trailing pages or headings. Large topics are generated in groups of four concepts. Finished groups are stored privately and reused on retry. The syllabus flags unmatched numbered headings for review. Section grouping and heading matches are structural checks, not evidence that a live model captured every concept. A process or provider failure after a request was accepted can still incur provider cost even when no user entitlement is charged.

### Saved library capacity and local PostgreSQL verification

The Normal library defaults to 50 saved records. It does not reset monthly and is separate from the five successful PDF uploads per UTC month. Set `XAMCODE_SAVED_STUDY_LIMIT` to an integer from 1 to 1000 to change the deployment limit. The catalog reserves larger library capacities for future paid plans; paid access remains disabled. Existing studies remain readable when over capacity, and the app never removes rows automatically. Deleting a study frees one library slot without returning a consumed monthly PDF credit.

On cloud storage, apply `20261130020000_staged_library_limit.sql` after the study and usage migrations. The insert trigger and the quota RPC share an owner lock, so an insert rejected by either rule rolls back without consuming quota. The app's listing query fetches only summary fields. Existing rows need no migration.

For isolated local SQL testing, install `@electric-sql/pglite` in a scratch directory, point `XAMCODE_PGLITE_MODULE` at the installed package directory and run `node --test tests/staged-postgres.test.js`. The test applies the actual migrations to a fresh database and checks SQL roles, the five-credit boundary, revision conflicts, failure release, previous UTC buckets, retention of ten studies over two buckets, deletion accounting and disk reopen. The local embedded database does not verify Supabase's hosted REST gateway, live OTP, or network-separated workers.

For the concurrent test, install `embedded-postgres` in the same scratch directory and set `XAMCODE_NATIVE_PG_MODULE` to its installed entry point. The test runs a temporary server on loopback and verifies that the second independent connection waits on the owner lock, then fails with the quota SQLSTATE without leaving a saved record. Hosted validation still requires a private Supabase test project, two enrolled OTP identities, server-only test keys in the environment, and all three migrations applied in order. Do not apply them to production for this test.

### Referral and sandbox billing validation

- `npm run test:postgres` requires both scratch PostgreSQL runtimes documented above. A missing runtime fails the command. The separate Staged PostgreSQL CI workflow installs pinned test runtimes, uses no hosted credentials, and runs the migrations plus a native two-connection test.
- In a private test project, apply `20261130030000_staged_referrals.sql` and `20261130040000_sandbox_subscriptions.sql` after the three initial staged migrations. Do not apply them to production as part of validation.
- For private referral testing only, use cloud staged storage, enable `XAMCODE_REFERRALS_ENABLED=true`, and set `XAMCODE_REFERRAL_SIGNING_SECRET` to a stable server-side random secret of at least 32 characters. Invite signup uses the OTP provider's new-user metadata and validates the invite signature, email and provider account creation time at verification. Confirm those fields are delivered by the hosted provider. Do not rotate the secret during the pilot without planning HMAC identity-digest migration. Rewards go to the referrer only. Each is available for 30 days and can fund one successful PDF after the base quota runs out. Failed or expired reservations release the bonus, and a used bonus is never refunded by deleting a study.
- The nonproduction Razorpay webhook route is disabled by default. For a private sandbox set `XAMCODE_RAZORPAY_SANDBOX=true`, `XAMCODE_RAZORPAY_TEST_KEY_ID` and `XAMCODE_RAZORPAY_WEBHOOK_SECRET` privately, use cloud staged storage, and pre-register a test subscription row with its verified owner, provider plan and catalog price. Configure the Razorpay test webhook at `/api/billing/razorpay/sandbox-webhook`. The route requires signed raw bytes and writes only sandbox records. See the next section for the optional test checkout and paid quota flags. Taxes and live charging remain disabled.
- Hosted release checklist: provide the private Supabase project URL, a nonproduction public auth key and server-only Data API key through the environment, and two enrolled OTP test identities plus a fresh referral recipient. Apply the migrations in order, verify browser roles have no direct table/RPC access, run the hosted quota and recovery cases, then verify the email-code and bonus flow. Disable the referral flag on rollback and preserve the grant ledger. Keep public staged access and live checkout disabled.

### Registration and end-to-end test subscriptions

Default registration mode is `invite-only`. Put approved new private-beta emails in `XAMCODE_BETA_REGISTRATION_EMAILS` (comma separated). Existing verified users can sign in without an invite. Set `XAMCODE_REGISTRATION_MODE=open` only for a private onboarding test. Production additionally requires the separate public-registration flag and the staged release gate; leave both disabled. Referral links carry attribution and never override signup policy. OTP limits apply per normalized email in each app process, in addition to route and provider rate limits.

Apply the initial five staged migrations to an isolated Supabase project before local-to-hosted validation, then apply `20261130050000_sandbox_checkouts.sql` and `20261130060000_sandbox_paid_cycles.sql` to test the new routes. Keep the project URL, publishable auth key, service-only Data API key and test identities in the private environment. Use two enrolled test accounts and an eligible third account for referral verification. Check permissions before uploading real data. No staging project is selected automatically.

In a nonproduction app with cloud storage, the separate sandbox billing panel requires `XAMCODE_RAZORPAY_SANDBOX=true`, a `rzp_test_` key ID in `XAMCODE_RAZORPAY_TEST_KEY_ID`, its secret in `XAMCODE_RAZORPAY_TEST_KEY_SECRET`, and pre-existing matching test plan IDs in `XAMCODE_RAZORPAY_TEST_PLAN_PRO`, `XAMCODE_RAZORPAY_TEST_PLAN_PLUS`, and `XAMCODE_RAZORPAY_TEST_PLAN_PREMIUM`. Configure the test webhook secret and route described above. The app checks the remote interval, currency and amount before creating a checkout. It keeps multiple historical attempts per account, with at most one open attempt and cycle-end cancellation. Reconcile ambiguous create attempts against the Razorpay dashboard using the stored checkout ID before releasing an intent. The browser cannot confirm payment or grant access. Confirm that captured and renewal events update the private sandbox record, stale events do not revert it, and cancellation preserves the already-paid period.

For entitlement testing only, set `XAMCODE_SANDBOX_PAID_QUOTAS=true` in that nonproduction setup. Verified sandbox payment periods meter staged PDFs, lessons and provider-backed AURA independently of Normal UTC quotas. Cached reads are free and failed generation releases its reservation. The local lesson copilot and the legacy workspace are outside the staged provider ledger. On expiry, new generation uses Normal limits and saved studies remain readable. Roll back by disabling the sandbox flags and retaining checkout, payment and usage history. Do not enable live payments or public registration.

### Checkout lifecycle and private-beta validation

Apply `20261130070000_sandbox_checkout_lifecycle.sql` after the seven earlier staged migrations. It preserves previous checkout IDs and all payment events. Re-purchase and plan changes open a new attempt once the prior commitment is terminal and any current paid access has ended. There is no mid-cycle proration. Closing an unused provider checkout requests immediate cancellation only when Razorpay reports it is still created with zero paid charges. Other cancellations request cycle end. A late receipt for an overlapping period is recorded with outcome `overlap` and cannot grant another entitlement. Resolve such receipts with the sandbox operator before interpreting either subscription's renewal state.

A reserved attempt that never dispatched becomes abandoned after ten minutes. A definitive Razorpay rejection closes the attempt. A timeout or uncertain result stays unresolved. Find the test subscription by the attempt ID in its provider notes and use Recover test checkout. The server checks both plan and provider note before binding. If provider reconciliation confirms there was no subscription, an authorized staging operator can call `xc_fail_sandbox_checkout` for that owner and attempt. Do not release it on a timer or delete checkout or payment history. Webhooks that arrive before the binding is durable return a retryable response.

Private beta still requires a verified isolated Supabase project, both Supabase test keys and the site origin in the private environment, two enrolled OTP identities and an eligible third referral account, and the eight staged migrations applied in order. For payment checks use only a Razorpay test account, catalog-matched test plan IDs, the test API credentials and signing secret in the private environment. Collect sanitized status, role, quota and lifecycle results, without recording codes, keys, or source text. If checks fail, disable the private feature flags and keep all records while investigating. Do not undo the data migration by deleting financial attempts.
