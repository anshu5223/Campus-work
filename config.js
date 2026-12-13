// All the knobs in one place. Override with environment variables (see .env.example).
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

module.exports = {
  PORT: num(process.env.PORT, 3000),
  SESSION_SECRET: process.env.SESSION_SECRET || 'dev-only-secret-change-me',

  // Only emails ending with one of these domains can sign up (your "college trust" layer).
  // Comma-separated. Example: "iitrpr.ac.in,nitj.ac.in"
  ALLOWED_DOMAINS: (process.env.ALLOWED_DOMAINS || 'iitrpr.ac.in')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  // For local testing only: accept any email domain.
  DEV_ALLOW_ANY_EMAIL: process.env.DEV_ALLOW_ANY_EMAIL === '1',

  // Platform commission, taken from the helper's payout when the client approves.
  FEE_PERCENT: num(process.env.FEE_PERCENT, 10),

  // Helpers must hold an approved badge in a job's category before they can send proposals.
  REQUIRE_BADGE: process.env.REQUIRE_BADGE !== '0',

  // Free revisions the client can ask for before the job can be escalated to a dispute.
  MAX_REVISIONS: num(process.env.MAX_REVISIONS, 2),

  MIN_BUDGET: num(process.env.MIN_BUDGET, 50),
  MAX_BUDGET: num(process.env.MAX_BUDGET, 100000),

  // First admin account is created at startup if both are set.
  ADMIN_EMAIL: (process.env.ADMIN_EMAIL || '').toLowerCase(),
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',

  CATEGORIES: [
    'Web Development',
    'App Development',
    'Bug Fixing',
    'Graphic Design',
    'Video Editing',
    'Social Media',
    'Writing & Docs',
    'Mentoring & Tutoring',
  ],

  // Very simple screen against requests to buy graded work. It is NOT enough on its own:
  // keep human moderation (admin panel) as the real safeguard.
  BLOCKED_PATTERNS: [
    /\b(do|write|complete|solve|make)\s+(my|our)\s+(assignment|homework|exam|quiz|lab\s*report|thesis)/i,
    /\b(assignment|homework|exam|quiz)\s+(solution|answers?)\b/i,
    /\bsubmit\s+(it\s+)?(as|under)\s+my\s+name\b/i,
    /\bgraded\b.*\b(do it for me|complete for me)\b/i,
  ],
};
