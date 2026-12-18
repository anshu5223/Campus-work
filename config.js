// All the knobs in one place. Override with environment variables (see .env.example).
const fs = require('fs');
const path = require('path');

// Load .env if present (Node's built-in loader; real environment variables win over the file).
// Tests set CAMPUSWORK_SKIP_DOTENV=1 so a developer's local .env cannot change test behaviour.
const envFile = path.join(__dirname, '.env');
if (process.env.CAMPUSWORK_SKIP_DOTENV !== '1' && fs.existsSync(envFile)) process.loadEnvFile(envFile);

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

const config = {
  PORT: num(process.env.PORT, 3000),
  SESSION_SECRET: process.env.SESSION_SECRET || 'dev-only-secret-change-me',

  // Only emails ending with one of these domains can sign up (your "college trust" layer).
  // Comma-separated. Example: "iitrpr.ac.in,nitj.ac.in"
  ALLOWED_DOMAINS: (process.env.ALLOWED_DOMAINS || 'iitrpr.ac.in')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  // Anyone can sign up with any email and post jobs. Only a college email (above) lets you apply for jobs
  // or request skill badges. That keeps the student trust layer without making hosts jump through hoops.
  PASSWORD_MIN: num(process.env.PASSWORD_MIN, 8),
  // For local testing only: treat every email as a college email.
  DEV_ALLOW_ANY_EMAIL: process.env.DEV_ALLOW_ANY_EMAIL === '1',

  // Platform commission, taken from the helper's payout when the client approves.
  FEE_PERCENT: num(process.env.FEE_PERCENT, 10),

  // Helpers must hold an approved badge in a job's category before they can send proposals.
  REQUIRE_BADGE: process.env.REQUIRE_BADGE !== '0',

  // Free revisions the client can ask for before the job can be escalated to a dispute.
  MAX_REVISIONS: num(process.env.MAX_REVISIONS, 2),

  // If the client neither approves, asks for a revision nor disputes within this many days of a
  // delivery, the escrow is released to the helper automatically.
  AUTO_RELEASE_DAYS: num(process.env.AUTO_RELEASE_DAYS, 3),

  // Razorpay escrow. Leave the key id/secret empty for direct payment (client pays the helper by UPI/cash).
  RAZORPAY_KEY_ID: (process.env.RAZORPAY_KEY_ID || '').trim(),
  RAZORPAY_KEY_SECRET: (process.env.RAZORPAY_KEY_SECRET || '').trim(),
  RAZORPAY_WEBHOOK_SECRET: (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
  RAZORPAY_API_BASE: (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com').replace(/\/+$/, ''),
  // Live keys move real money; refuse them unless explicitly allowed.
  RAZORPAY_ALLOW_LIVE: process.env.RAZORPAY_ALLOW_LIVE === '1',

  // AI skill checker (see skillcheck.js). It only SUGGESTS a decision on badge requests.
  SKILLCHECK_ENABLED: process.env.SKILLCHECK_ENABLED !== '0',
  // Off by default. When on, a request the checker rates "approve" is approved without waiting for an admin.
  SKILLCHECK_AUTO_APPROVE: process.env.SKILLCHECK_AUTO_APPROVE === '1',
  // Optional: raises GitHub's rate limit from 60 to 5000 requests an hour.
  GITHUB_TOKEN: (process.env.GITHUB_TOKEN || '').trim(),
  // Optional AI judge, any OpenAI-compatible chat endpoint. Default is Hugging Face Inference Providers.
  SKILLCHECK_LLM_BASE_URL: (process.env.SKILLCHECK_LLM_BASE_URL || 'https://router.huggingface.co/v1').replace(/\/+$/, ''),
  SKILLCHECK_LLM_API_KEY: (process.env.SKILLCHECK_LLM_API_KEY || process.env.HF_TOKEN || '').trim(),
  SKILLCHECK_LLM_MODEL: (process.env.SKILLCHECK_LLM_MODEL || 'Qwen/Qwen2.5-Coder-7B-Instruct').trim(),
  // Job difficulty the poster can pick (1-5). A helper's badge carries a level 1-5 from the skill check.
  DIFFICULTY_LABELS: ['Not specified', 'Simple fix', 'Small task', 'Standard project', 'Complex project', 'Expert work'],
  // false: a helper below the job's level only gets a warning. true: they cannot apply.
  SKILL_LEVEL_STRICT: process.env.SKILL_LEVEL_STRICT === '1',
  // Score (0-100) a helper should reach for each domain. Harder domains need more.
  // The checker suggests "approve" at required+10 or more, "not yet" below required-25, otherwise "review".
  SKILL_REQUIRED: { 'Web Development': 55, 'App Development': 60, 'Bug Fixing': 45 },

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

// Refuse to run publicly with settings that are only safe on your own computer.
if (process.env.NODE_ENV === 'production') {
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
    throw new Error('SESSION_SECRET must be set to a random string of 32+ characters in production.');
  }
  if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD.length < 10) {
    throw new Error('ADMIN_PASSWORD must be at least 10 characters in production.');
  }
  if (config.DEV_ALLOW_ANY_EMAIL) {
    console.warn('Ignoring DEV_ALLOW_ANY_EMAIL in production: only college emails can do helper work.');
    config.DEV_ALLOW_ANY_EMAIL = false;
  }
}

if (config.RAZORPAY_KEY_ID.startsWith('rzp_live_') && !config.RAZORPAY_ALLOW_LIVE) {
  throw new Error('RAZORPAY_KEY_ID is a live key. CampusWork runs Razorpay in test mode only; use an rzp_test_ key '
    + '(or set RAZORPAY_ALLOW_LIVE=1 once payouts, refunds and compliance are in place).');
}

module.exports = config;
