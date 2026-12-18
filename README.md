# CampusWork (MVP)

A marketplace where verified college students help other students and student-run startups,
with skill badges, simulated escrow, revisions, disputes and reviews.

## Run it (5 minutes)

Needs Node.js **22.13 or newer** (install the current LTS from https://nodejs.org). SQLite is built into Node, so there is nothing else to install. You may see an "ExperimentalWarning: SQLite" line on start; it is harmless.

```bash
npm install
npm run seed        # optional: demo users and jobs (password for all: password123)
npm start           # http://localhost:3000
```

Demo logins after seeding: `admin@demo.test`, `asha@demo.test` (has badges), `ravi@demo.test`, `meera@demo.test`.

To sign up with a real email locally, either set your college domain or allow any email while testing:

```bash
ALLOWED_DOMAINS=iitrpr.ac.in npm start
DEV_ALLOW_ANY_EMAIL=1 npm start          # testing only
```

Create your own admin account by setting `ADMIN_EMAIL` and `ADMIN_PASSWORD` when starting (see `.env.example`).
Tip for day one, when nobody has a badge yet: `REQUIRE_BADGE=0 npm start`.

Run the tests: `npm test`

Settings can go in a `.env` file (copy `.env.example`); it is loaded automatically and real environment variables win.

## Payments: Razorpay (test mode) or simulated

With no keys set, CampusWork keeps the **simulated escrow** (a database status plus a ledger). To use Razorpay:

1. In the Razorpay Dashboard switch to **Test Mode**, create API keys, and put them in `.env` as
   `RAZORPAY_KEY_ID` (`rzp_test_…`) and `RAZORPAY_KEY_SECRET`. Live keys are refused unless `RAZORPAY_ALLOW_LIVE=1`.
2. Add a webhook (Account & Settings → Webhooks) pointing to `https://<your-host>/webhooks/razorpay` with the events
   `payment.captured`, `order.paid` and `payment.failed`, and set the same secret as `RAZORPAY_WEBHOOK_SECRET`.
   For local testing expose your port with a tunnel (e.g. `ngrok http 3000`). Keep **automatic capture** on (the default).
3. Restart. The log says `Payments: Razorpay TEST mode`.

Flow: **Hire & pay** creates a Razorpay order (`POST /proposals/:id/accept`) → Razorpay Checkout → the browser posts the
result to `/payments/verify`, where the signature is checked → the helper is hired and the money is marked held.
The webhook confirms the same payment server-to-server (for when the browser closes early). Both paths are idempotent.
A payment that arrives after the job was closed, or a dispute decided for the client, is listed under
**Razorpay refunds to process** in `/admin`. Refund it in the Razorpay Dashboard, then click *Mark refunded*.
Test payments: UPI `success@razorpay` or a [test card](https://razorpay.com/docs/payments/payments/test-card-details/).

## How the flow works

1. **Sign up** with any email and a 6+ character password (`PASSWORD_MIN`). Posting jobs works with any email; applying for jobs and requesting badges needs a college email (domain allow-list in `config.js`).
2. **Request a skill badge** (portfolio link). An **admin approves** it in `/admin`.
3. A client **posts a job** (project help or startup work). A confirmation box and a keyword screen discourage graded-work requests.
4. Badged helpers **send proposals**. The client **hires one**, which moves the price into **escrow**.
5. Helper **submits work**. Client **approves** (money released, 10% fee) or **requests a revision** (2 free by default).
   If the client does none of approve / revise / dispute within **3 days** (`AUTO_RELEASE_DAYS`), the payment is
   **released automatically**. The server checks every 15 minutes and whenever the job page is opened.
6. Either side can **open a dispute**. An admin decides: release to helper or refund client.
7. Both sides **leave reviews**; profiles show badges, rating and completed jobs.

Every step creates an **in-app notification** (bell in the header, `/notifications`). Each user has a **referral code**
(dashboard → *Invite friends*, link `/signup?ref=CODE`). Referrers are notified when a friend joins and when the friend
completes a first job. There is no referral reward yet; that is a product decision.

## Project layout

| File | What it does |
|---|---|
| `server.js` | Express app, routes, sessions, CSRF protection |
| `services.js` | All business rules (jobs, escrow, payments, auto-release, disputes, reviews, notifications, referrals). Start here to change behaviour |
| `payments.js` | Razorpay client: create order, verify checkout and webhook signatures |
| `db.js` | SQLite schema (users, badges, jobs, proposals, messages, reviews, transactions, payments, notifications) + migrations |
| `config.js` | Fees, categories, allowed email domains, limits |
| `views/` | EJS page templates; `public/style.css` styling |
| `test/flow.test.js` | End-to-end tests of the whole flow (simulated escrow) |
| `test/razorpay.test.js` | Razorpay flow against a local mock of the Orders API |

## What is NOT real yet (do these before real users and real money)

- **Only collection is real (test mode).** Razorpay collects the client's payment, but **paying helpers is not
  automated**: `releaseEscrow` only writes the ledger. Payouts need Razorpay Route or RazorpayX (plus helper KYC).
  Refunds are flagged for an admin to do by hand in the Dashboard. Check the gateway's rules for holding and paying
  out third-party money, plus GST and KYC requirements, before going live.
- **Email is not verified.** Anyone who can type a college address can sign up. Add an email OTP / magic link
  before launch (e.g. via Resend, SendGrid or your college SMTP).
- **Sessions are in memory** and the database is a local SQLite file. For deployment use a persistent session
  store and move to Postgres (Supabase / Neon) or keep SQLite on a persistent disk with backups.
- **Set `SESSION_SECRET`** to a long random value and run behind HTTPS with `NODE_ENV=production`.
- **Graded-work screening is only a keyword filter.** Real enforcement is moderation: review reports,
  ban repeat offenders, and agree the policy with your college.
- Notifications are in-app only (no email / WhatsApp yet). No file uploads, password reset or rate limiting beyond login attempts yet.

## Suggested next steps

1. Email OTP verification and password reset.
2. Automated payouts to helpers (Razorpay Route / RazorpayX) and API refunds.
3. Email / WhatsApp delivery for the existing in-app notifications.
4. Squads: multi-helper jobs with a lead and a reviewer.
5. Auto-generated verified portfolio / work transcript from completed jobs.

## AI skill checker

When a helper requests a badge, `skillcheck.js` reads their public GitHub and gives the admin a suggested decision
on `/admin` (score out of 100, level 1-5, reasons and concerns). It is a suggestion: **admins still approve or reject**.

- **Rule-based score** (always on): original repos in a relevant language, size, recent activity, descriptions, stars, account age. Forks do not count.
- **Optional AI model**: set `HF_TOKEN` and a code model (default `Qwen/Qwen2.5-Coder-7B-Instruct`, through Hugging Face's OpenAI-compatible router) reviews the same evidence. The final score is 60% model, 40% rules. If the model fails, the rule score is used and the report says so.
- **Decision**: "approve" at the domain's required score + 10, "not yet" below required - 25, otherwise "review". Required scores per domain are in `config.js` (`SKILL_REQUIRED`).
- Only Web Development, App Development and Bug Fixing can be read automatically, and only from a GitHub link. Everything else goes to a human with a "manual review" note.
- `SKILLCHECK_AUTO_APPROVE=1` (off by default) approves clear "approve" suggestions without waiting. Nothing is ever rejected automatically.
- Later: once many jobs are completed, train a small model on real outcomes (reviews, disputes) instead of the fixed rules.

Demo users from `npm run seed` use `@demo.test` emails, so start the app with `DEV_ALLOW_ANY_EMAIL=1` if you want them to apply for jobs.

## Job difficulty and helper level

Posters can pick a difficulty from 1 to 5 when posting a job. A helper's badge carries a skill level from 1 to 5
(saved by the AI skill check). No AI runs when someone applies: the app only compares the two numbers.

- A helper **below** the job's level sees a warning, and the client sees a "Below this job's level" tag on their proposal.
- Badges with no level (design, video, writing, or approved before the checker) show "not rated" and are never penalised.
- Each proposal shows the helper's level, rating and completed jobs, so the client can pick. The client always decides.
- `SKILL_LEVEL_STRICT=1` blocks helpers below the job's level instead of only warning them.
