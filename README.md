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

## How the flow works

1. **Sign up** with a college email (domain allow-list in `config.js`).
2. **Request a skill badge** (portfolio link). An **admin approves** it in `/admin`.
3. A client **posts a job** (project help or startup work). A confirmation box and a keyword screen discourage graded-work requests.
4. Badged helpers **send proposals**. The client **hires one**, which moves the price into **escrow**.
5. Helper **submits work**. Client **approves** (money released, 10% fee) or **requests a revision** (2 free by default).
6. Either side can **open a dispute**. An admin decides: release to helper or refund client.
7. Both sides **leave reviews**; profiles show badges, rating and completed jobs.

## Project layout

| File | What it does |
|---|---|
| `server.js` | Express app, routes, sessions, CSRF protection |
| `services.js` | All business rules (jobs, escrow, disputes, reviews). Start here to change behaviour |
| `db.js` | SQLite schema (users, badges, jobs, proposals, messages, reviews, transactions) |
| `config.js` | Fees, categories, allowed email domains, limits |
| `views/` | EJS page templates; `public/style.css` styling |
| `test/flow.test.js` | End-to-end tests of the whole flow |

## What is NOT real yet (do these before real users and real money)

- **Payments are simulated.** "Escrow" is a database status plus a ledger table. Integrate Razorpay / Cashfree
  and replace `acceptProposal` (hold funds) and `releaseEscrow` / `refundEscrow` (payouts) in `services.js`.
  Check the gateway's rules for holding and paying out third-party money, plus GST and KYC requirements.
- **Email is not verified.** Anyone who can type a college address can sign up. Add an email OTP / magic link
  before launch (e.g. via Resend, SendGrid or your college SMTP).
- **Sessions are in memory** and the database is a local SQLite file. For deployment use a persistent session
  store and move to Postgres (Supabase / Neon) or keep SQLite on a persistent disk with backups.
- **Set `SESSION_SECRET`** to a long random value and run behind HTTPS with `NODE_ENV=production`.
- **Graded-work screening is only a keyword filter.** Real enforcement is moderation: review reports,
  ban repeat offenders, and agree the policy with your college.
- No file uploads, notifications, password reset or rate limiting beyond login attempts yet.

## Suggested next steps

1. Email OTP verification and password reset.
2. Razorpay escrow-style payments.
3. Notifications (email / WhatsApp) for new proposals, delivery and approval.
4. Squads: multi-helper jobs with a lead and a reviewer.
5. Auto-generated verified portfolio / work transcript from completed jobs.
