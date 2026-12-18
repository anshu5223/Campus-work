# CampusWork

A campus marketplace where verified college students help other students and student-run startups,
with skill badges, revisions, disputes and reviews.

## Put it online (Render)

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo. `render.yaml` sets up the web service, a 1 GB persistent disk for
   the database, a random `SESSION_SECRET` and `ALLOWED_DOMAINS=iitrpr.ac.in`.
3. Render asks for `ADMIN_EMAIL` and `ADMIN_PASSWORD` (10+ characters). That account is created on first start;
   log in with it and open `/admin` to approve skill badges and settle disputes.
4. Share the `https://….onrender.com` link (or add your own domain in Render → Settings → Custom Domains).

The disk needs Render's paid Starter instance. On the free plan the database is wiped on every deploy.
Back up `/var/data/campuswork.db` regularly (Render → Disks → Snapshots are taken daily).

Production safety checks: the app refuses to start with `NODE_ENV=production` unless `SESSION_SECRET` is 32+ characters
and the admin password is 10+ characters, and it ignores `DEV_ALLOW_ANY_EMAIL`. Sessions are stored in the database,
so redeploys don't log people out.

## Run it on your computer

Needs Node.js **22.13 or newer** (https://nodejs.org). SQLite is built into Node, so there is nothing else to install.

```bash
npm install
npm start           # http://localhost:3000
npm test
```

Settings can go in a `.env` file (copy `.env.example`); it is loaded automatically and real environment variables win.
Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` there to get an admin account. To try helper features without a college
email, add `DEV_ALLOW_ANY_EMAIL=1` (local only). Tip for the first days, when nobody has a badge yet: `REQUIRE_BADGE=0`.

## Payments: direct by default, Razorpay optional

**Direct (default, no keys set).** CampusWork never touches money. When the client hires, the agreed price is recorded;
once they approve the work, they pay the helper directly by UPI or cash, and both get a notification saying so.
There is no platform fee in this mode, and disputes decide whether the client owes the helper.

**Razorpay escrow (optional).** With keys set, CampusWork collects the payment, holds it until approval and takes
`FEE_PERCENT`. Paying helpers out is still manual (see below), so only switch this on once that is sorted.

1. In the Razorpay Dashboard create API keys and put them in the environment as
   `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Live keys are refused unless `RAZORPAY_ALLOW_LIVE=1`.
2. Add a webhook (Account & Settings → Webhooks) pointing to `https://<your-host>/webhooks/razorpay` with the events
   `payment.captured`, `order.paid` and `payment.failed`, and set the same secret as `RAZORPAY_WEBHOOK_SECRET`.
3. Restart. The log says `Payments: Razorpay TEST mode` (or LIVE).

Flow: **Hire & pay** creates a Razorpay order → Razorpay Checkout → the browser posts the result to `/payments/verify`,
where the signature is checked → the helper is hired and the money is marked held. The webhook confirms the same payment
server-to-server. A payment that arrives after the job was closed, or a dispute decided for the client, is listed under
**Razorpay refunds to process** in `/admin`. Refund it in the Razorpay Dashboard, then click *Mark refunded*.

## How the flow works

1. **Sign up** with any email and an 8+ character password (`PASSWORD_MIN`). Posting jobs works with any email; applying for jobs and requesting badges needs a college email (domain allow-list in `config.js`).
2. **Request a skill badge** (portfolio link). An **admin approves** it in `/admin`.
3. A client **posts a job** (project help or startup work). A confirmation box and a keyword screen discourage graded-work requests.
4. Badged helpers **send proposals**. The client **hires one** at the agreed price (with Razorpay: paid into **escrow**).
5. Helper **submits work**. Client **approves** (then pays the helper directly; with Razorpay: money released, minus the fee)
   or **requests a revision** (2 free by default). If the client does none of approve / revise / dispute within **3 days**
   (`AUTO_RELEASE_DAYS`), the work is **approved automatically**. The server checks every 15 minutes and whenever the job page is opened.
6. Either side can **open a dispute**. An admin decides for the helper (client pays) or for the client (nothing owed / refund).
7. Both sides **leave reviews**; profiles show badges, rating and completed jobs.

Every step creates an **in-app notification** (bell in the header, `/notifications`). Each user has a **referral code**
(dashboard → *Invite friends*, link `/signup?ref=CODE`). Referrers are notified when a friend joins and when the friend
completes a first job. There is no referral reward yet; that is a product decision.

## Project layout

| File | What it does |
|---|---|
| `server.js` | Express app, routes, sessions, CSRF protection, `/healthz` |
| `sessionstore.js` | Keeps login sessions in SQLite so restarts don't log people out |
| `render.yaml` | Render deploy config (web service + persistent disk) |
| `services.js` | All business rules (jobs, payments, auto-release, disputes, reviews, notifications, referrals). Start here to change behaviour |
| `payments.js` | Razorpay client: create order, verify checkout and webhook signatures |
| `db.js` | SQLite schema (users, badges, jobs, proposals, messages, reviews, transactions, payments, notifications) + migrations |
| `config.js` | Fees, categories, allowed email domains, limits |
| `views/` | EJS page templates; `public/style.css` styling |
| `test/flow.test.js` | End-to-end tests of the whole flow (direct payment) |
| `test/razorpay.test.js` | Razorpay flow against a local mock of the Orders API |

## Known limits (worth fixing as usage grows)

- **Razorpay payouts are manual.** If you turn Razorpay on, it collects the client's payment, but paying helpers is
  not automated: `releaseEscrow` only writes the ledger. Payouts need Razorpay Route or RazorpayX (plus helper KYC).
  Check the gateway's rules for holding third-party money, GST and KYC before using live keys.
- **Direct payments rely on trust.** CampusWork can't force a client to pay after approving; reviews and admin
  moderation are the safeguard.
- **Email is not verified.** Anyone who can type a college address can sign up and act as a helper. Add an email
  OTP / magic link (e.g. via Resend, SendGrid or your college SMTP) as the next step.
- **One server, SQLite.** Fine for a campus; for much more traffic move to Postgres.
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

## Job difficulty and helper level

Posters can pick a difficulty from 1 to 5 when posting a job. A helper's badge carries a skill level from 1 to 5
(saved by the AI skill check). No AI runs when someone applies: the app only compares the two numbers.

- A helper **below** the job's level sees a warning, and the client sees a "Below this job's level" tag on their proposal.
- Badges with no level (design, video, writing, or approved before the checker) show "not rated" and are never penalised.
- Each proposal shows the helper's level, rating and completed jobs, so the client can pick. The client always decides.
- `SKILL_LEVEL_STRICT=1` blocks helpers below the job's level instead of only warning them.
