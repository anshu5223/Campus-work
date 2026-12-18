// Business logic lives here (not in routes) so it is easy to test and later move to a real payment gateway.
const crypto = require('crypto');
const db = require('./db');
const cfg = require('./config');
const gateway = require('./payments');
// Online = Razorpay keys are set and CampusWork really holds the money. Otherwise students pay each
// other directly (UPI/cash) after the work is approved: CampusWork records the agreed price but never
// touches the money, so it takes no fee and keeps no money ledger.
const online = () => gateway.isEnabled();

class RuleError extends Error {}
const fail = msg => { throw new RuleError(msg); };

const getJob = id => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
const DAY_MS = 24 * 60 * 60 * 1000;
// SQLite datetime('now') format (UTC, "YYYY-MM-DD HH:MM:SS") <-> JS milliseconds
const sqlTime = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const parseSqlTime = s => new Date(String(s).replace(' ', 'T') + 'Z').getTime();

// ---------- notifications ----------

function notify(userId, type, body, link = '') {
  if (!userId) return;
  // Chat messages: one unread notification per conversation is enough.
  if (type === 'message' && db.prepare(
    "SELECT 1 FROM notifications WHERE user_id=? AND type='message' AND link=? AND read_at IS NULL").get(userId, link)) return;
  db.prepare('INSERT INTO notifications (user_id, type, body, link) VALUES (?,?,?,?)')
    .run(userId, type, String(body).slice(0, 500), link);
}

function notifyAdmins(type, body, link) {
  for (const a of db.prepare("SELECT id FROM users WHERE role='admin'").all()) notify(a.id, type, body, link);
}

const unreadCount = userId =>
  db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL').get(userId).n;

const listNotifications = (userId, limit = 50) =>
  db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, limit);

// Marks one notification read and returns the (internal) link to open, or null if it is not the user's.
function openNotification(userId, id) {
  const n = db.prepare('SELECT * FROM notifications WHERE id=? AND user_id=?').get(id, userId);
  if (!n) return null;
  if (!n.read_at) db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE id=?").run(id);
  return n.link && n.link.startsWith('/') && !n.link.startsWith('//') ? n.link : '/notifications';
}

function markAllRead(userId) {
  db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE user_id=? AND read_at IS NULL").run(userId);
}

// ---------- referrals ----------

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I; 32 symbols, so bytes map without bias

function newReferralCode(name) {
  const prefix = String(name || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'CW';
  for (let i = 0; i < 20; i++) {
    const code = prefix + [...crypto.randomBytes(4)].map(b => REF_ALPHABET[b % 32]).join('');
    if (!db.prepare('SELECT 1 FROM users WHERE referral_code=?').get(code)) return code;
  }
  throw new Error('Could not generate a unique referral code.');
}

const normaliseCode = code => String(code || '').trim().toUpperCase();

function findReferrer(code) {
  const c = normaliseCode(code);
  return c ? db.prepare('SELECT id, name FROM users WHERE referral_code=?').get(c) || null : null;
}

// Users created before referral codes existed (or by seed/bootstrap) get one on first use.
function referralCodeFor(userId) {
  const u = db.prepare('SELECT name, referral_code FROM users WHERE id=?').get(userId);
  if (!u) fail('User not found.');
  if (u.referral_code) return u.referral_code;
  const code = newReferralCode(u.name);
  db.prepare('UPDATE users SET referral_code=? WHERE id=?').run(code, userId);
  return code;
}

// Creates a member account. `referralCode` is optional; an unknown code is an error so typos are caught.
function createUser({ name, email, passwordHash, college = '', referralCode = '' }) {
  const referrer = normaliseCode(referralCode) ? findReferrer(referralCode) : null;
  if (normaliseCode(referralCode) && !referrer) fail('That referral code does not exist. Check it or leave the field empty.');
  const r = db.prepare('INSERT INTO users (name, email, password_hash, college, referral_code, referred_by) VALUES (?,?,?,?,?,?)')
    .run(name, email, passwordHash, college, newReferralCode(name), referrer ? referrer.id : null);
  if (referrer) notify(referrer.id, 'referral', `${name} joined CampusWork with your referral code.`, '/dashboard#referrals');
  return Number(r.lastInsertRowid);
}

function referralStats(userId) {
  const referred = db.prepare(`SELECT u.id, u.name, u.created_at,
      (SELECT COUNT(*) FROM jobs j WHERE j.status='completed' AND (j.helper_id=u.id OR j.requester_id=u.id)) AS completed
      FROM users u WHERE u.referred_by=? ORDER BY u.id DESC`).all(userId);
  return {
    code: referralCodeFor(userId),
    signups: referred.length,
    active: referred.filter(r => r.completed > 0).length,
    referred: referred.slice(0, 20),
  };
}

// ---------- jobs & proposals ----------

function isBlockedText(text) {
  return cfg.BLOCKED_PATTERNS.some(re => re.test(text));
}

function hasApprovedBadge(userId, domain) {
  return !!db.prepare(
    "SELECT 1 FROM badges WHERE user_id = ? AND domain = ? AND status = 'approved'"
  ).get(userId, domain);
}

function createJob(userId, f) {
  const title = (f.title || '').trim();
  const description = (f.description || '').trim();
  const budget = parseInt(f.budget, 10);
  if (title.length < 5 || title.length > 120) fail('Title must be 5–120 characters.');
  if (description.length < 20 || description.length > 4000) fail('Description must be 20–4000 characters.');
  if (!cfg.CATEGORIES.includes(f.category)) fail('Pick a valid category.');
  if (!Number.isInteger(budget) || budget < cfg.MIN_BUDGET || budget > cfg.MAX_BUDGET)
    fail(`Budget must be between ₹${cfg.MIN_BUDGET} and ₹${cfg.MAX_BUDGET}.`);
  if (f.integrity !== 'on')
    fail('Please confirm this is not graded work that will be submitted as someone else\'s own.');
  if (isBlockedText(`${title}\n${description}`))
    fail('This looks like a request for graded work to be done for you. CampusWork only supports help, mentoring and real projects. Reword it if this is not the case.');
  const kind = f.kind === 'startup_work' ? 'startup_work' : 'project_help';
  const deadline = /^\d{4}-\d{2}-\d{2}$/.test(f.deadline || '') ? f.deadline : '';
  const d = parseInt(f.difficulty, 10);
  const difficulty = d >= 1 && d <= 5 ? d : 0;
  const r = db.prepare(`INSERT INTO jobs (requester_id, title, description, category, kind, budget, deadline, difficulty)
                        VALUES (?,?,?,?,?,?,?,?)`)
    .run(userId, title, description, f.category, kind, budget, deadline, difficulty);
  return r.lastInsertRowid;
}

// Anyone can sign up with any email, but only a college email can do helper work (apply, request badges).
function isCollegeEmail(email) {
  if (cfg.DEV_ALLOW_ANY_EMAIL) return true;
  const domain = String(email || '').toLowerCase().split('@')[1] || '';
  return cfg.ALLOWED_DOMAINS.some(d => domain === d || domain.endsWith('.' + d));
}
function requireCollegeEmail(userId, what) {
  const u = db.prepare('SELECT email FROM users WHERE id=?').get(userId);
  if (!u || !isCollegeEmail(u.email))
    fail(`${what} needs a college email (${cfg.ALLOWED_DOMAINS.map(d => '@' + d).join(', ')}). Posting jobs works with any email.`);
}

// The helper's skill level (1-5) in a domain, from the AI skill check saved on their approved badge.
// null when the badge has no level (design/video/writing badges, or approved before the checker existed).
function helperLevel(userId, domain) {
  const b = db.prepare("SELECT ai_level FROM badges WHERE user_id=? AND domain=? AND status='approved'").get(userId, domain);
  return b && b.ai_level ? b.ai_level : null;
}
// Compare a helper with a job. No AI involved: it only compares two saved numbers.
//   none: the poster set no difficulty | unrated: the helper has no level | below: helper level < job difficulty | ok
function levelFit(userId, job) {
  const level = helperLevel(userId, job.category);
  let status = 'ok';
  if (!job.difficulty) status = 'none';
  else if (level === null) status = 'unrated';
  else if (level < job.difficulty) status = 'below';
  return { level, difficulty: job.difficulty || 0, status };
}

function createProposal(helperId, jobId, f) {
  const job = getJob(jobId);
  if (!job) fail('Job not found.');
  if (job.status !== 'open') fail('This job is no longer open.');
  if (job.requester_id === helperId) fail('You cannot send a proposal on your own job.');
  requireCollegeEmail(helperId, 'Applying for jobs');
  const fit = levelFit(helperId, job);
  if (cfg.SKILL_LEVEL_STRICT && fit.status === 'below')
    fail(`This job is level ${fit.difficulty} (${cfg.DIFFICULTY_LABELS[fit.difficulty]}) and your ${job.category} skill level is ${fit.level}. Try easier jobs or improve your portfolio.`);
  if (cfg.REQUIRE_BADGE && !hasApprovedBadge(helperId, job.category))
    fail(`You need an approved "${job.category}" badge to apply. Request one from your profile.`);
  const price = parseInt(f.price, 10);
  const message = (f.message || '').trim();
  if (!Number.isInteger(price) || price < cfg.MIN_BUDGET || price > cfg.MAX_BUDGET) fail('Enter a valid price.');
  if (message.length < 10 || message.length > 1500) fail('Message must be 10–1500 characters.');
  try {
    db.prepare('INSERT INTO proposals (job_id, helper_id, price, message) VALUES (?,?,?,?)')
      .run(jobId, helperId, price, message);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) fail('You already sent a proposal for this job.');
    throw e;
  }
  const helper = db.prepare('SELECT name FROM users WHERE id=?').get(helperId);
  notify(job.requester_id, 'proposal', `${helper.name} sent a proposal (₹${price}) on "${job.title}".`, `/jobs/${job.id}`);
}

// ---------- hiring & escrow ----------

// Checks that `requesterId` may hire on this proposal right now. Returns { p, job }.
function loadHire(requesterId, proposalId) {
  const p = db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId);
  if (!p) fail('Proposal not found.');
  const job = getJob(p.job_id);
  if (job.requester_id !== requesterId) fail('Only the job owner can hire.');
  if (job.status !== 'open') fail('This job is no longer open.');
  if (p.status !== 'pending') fail('Proposal is not pending.');
  return { p, job };
}

// Moves the job into escrow. Callers must run this inside a transaction.
function hire(p, job) {
  const others = db.prepare("SELECT helper_id FROM proposals WHERE job_id = ? AND id != ? AND status = 'pending'").all(job.id, p.id);
  db.prepare("UPDATE proposals SET status = 'accepted' WHERE id = ?").run(p.id);
  db.prepare("UPDATE proposals SET status = 'rejected' WHERE job_id = ? AND id != ?").run(job.id, p.id);
  db.prepare(`UPDATE jobs SET status='in_progress', helper_id=?, agreed_price=?, escrow_status='held',
              updated_at=datetime('now') WHERE id=?`).run(p.helper_id, p.price, job.id);
  if (online()) {
    db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,?, 'escrow_hold', ?)")
      .run(job.id, job.requester_id, p.price);
  }
  notify(p.helper_id, 'hired', online()
    ? `You were hired for "${job.title}" at ₹${p.price}. The payment is held in escrow. You can start now.`
    : `You were hired for "${job.title}" at ₹${p.price}. The client pays you directly once they approve your work. You can start now.`,
  `/jobs/${job.id}`);
  for (const o of others) notify(o.helper_id, 'proposal_closed', `The client hired someone else for "${job.title}".`, `/jobs/${job.id}`);
}

// The job poster turns down one proposal. The job stays open for the others, and the helper is told.
function rejectProposal(requesterId, proposalId) {
  const { p, job } = loadHire(requesterId, proposalId); // same checks as hiring: owner, job open, proposal pending
  db.prepare("UPDATE proposals SET status = 'rejected' WHERE id = ?").run(p.id);
  notify(p.helper_id, 'proposal_closed', `The client did not choose your proposal for "${job.title}". You can look for other jobs.`, `/jobs/${job.id}`);
  return job.id;
}

// Direct payment: used when Razorpay keys are not configured. Hiring only records the agreed price.
const acceptProposal = db.transaction((requesterId, proposalId) => {
  if (gateway.isEnabled()) fail('Online payment is required to hire. Use the "Hire & pay" button.');
  const { p, job } = loadHire(requesterId, proposalId);
  hire(p, job);
});

// Razorpay: create (or reuse) an order for this proposal. The job is hired only once the
// payment is confirmed by confirmPayment (checkout callback or webhook).
async function startPayment(requesterId, proposalId) {
  if (!gateway.isEnabled()) fail('Online payments are not configured.');
  const { p, job } = loadHire(requesterId, proposalId);
  const findOpenOrder = () => db.prepare(
    "SELECT * FROM payments WHERE proposal_id=? AND payer_id=? AND status='created' AND amount=? ORDER BY id DESC"
  ).get(p.id, requesterId, p.price);
  let payment = findOpenOrder();
  if (!payment) {
    const order = await gateway.createOrder({
      amountPaise: p.price * 100,
      receipt: `cw_j${job.id}_p${p.id}_${Date.now().toString(36)}`.slice(0, 40),
      notes: { job_id: String(job.id), proposal_id: String(p.id) },
    });
    db.prepare('INSERT INTO payments (job_id, proposal_id, payer_id, amount, order_id) VALUES (?,?,?,?,?)')
      .run(job.id, p.id, requesterId, p.price, order.id);
    payment = db.prepare('SELECT * FROM payments WHERE order_id=?').get(order.id);
  }
  const helper = db.prepare('SELECT name FROM users WHERE id=?').get(p.helper_id);
  return { payment, job, proposal: p, helperName: helper.name };
}

// Marks an order paid and hires the helper. Idempotent: the checkout callback and the webhook
// can both arrive, in either order. `payerId` is checked for the browser callback only.
// Returns { result: 'paid' | 'refund_due' | 'duplicate', jobId }.
const confirmPayment = db.transaction(({ orderId, paymentId, amountPaise, payerId }) => {
  const pay = db.prepare('SELECT * FROM payments WHERE order_id=?').get(orderId);
  if (!pay) fail('Unknown payment order.');
  if (payerId !== undefined && pay.payer_id !== payerId) fail('This payment belongs to another account.');
  if (pay.status !== 'created') return { result: 'duplicate', jobId: pay.job_id };
  if (amountPaise !== undefined && amountPaise !== pay.amount * 100) fail('Paid amount does not match the order.');

  const p = db.prepare('SELECT * FROM proposals WHERE id=?').get(pay.proposal_id);
  const job = getJob(pay.job_id);
  if (job.status === 'open' && p.status === 'pending') {
    hire(p, job);
    db.prepare("UPDATE payments SET status='paid', payment_id=?, updated_at=datetime('now') WHERE id=?").run(paymentId, pay.id);
    notify(pay.payer_id, 'payment', `Payment of ₹${pay.amount} received for "${job.title}". It is held in escrow until you approve the work.`, `/jobs/${job.id}`);
    return { result: 'paid', jobId: job.id };
  }
  // Paid, but the job was meanwhile cancelled or given to someone else: the money must go back.
  db.prepare(`UPDATE payments SET status='refund_due', payment_id=?, note='Job was no longer open when the payment arrived.',
              updated_at=datetime('now') WHERE id=?`).run(paymentId, pay.id);
  notify(pay.payer_id, 'payment', `Your payment of ₹${pay.amount} for "${job.title}" arrived after the job was closed. It will be refunded.`, `/jobs/${job.id}`);
  notifyAdmins('refund_due', `Refund due: ₹${pay.amount} (${paymentId}) for job #${job.id}.`, '/admin');
  return { result: 'refund_due', jobId: job.id };
});

function recordPaymentFailure(orderId, reason) {
  db.prepare("UPDATE payments SET note=?, updated_at=datetime('now') WHERE order_id=? AND status='created'")
    .run(`Last attempt failed: ${String(reason || 'unknown').slice(0, 200)}`, orderId);
}

const paidPaymentForJob = jobId =>
  db.prepare("SELECT * FROM payments WHERE job_id=? AND status IN ('paid','refund_due','refunded') ORDER BY id DESC").get(jobId);

function submitWork(helperId, jobId, f) {
  const job = getJob(jobId);
  if (!job || job.helper_id !== helperId) fail('Only the hired helper can submit work.');
  if (job.status !== 'in_progress') fail('Work can only be submitted while the job is in progress.');
  const text = (f.submission_text || '').trim();
  const url = (f.submission_url || '').trim();
  if (!text && !url) fail('Add a note or a link to your delivery.');
  if (url && !/^https?:\/\//i.test(url)) fail('Delivery link must start with http:// or https://');
  db.prepare(`UPDATE jobs SET status='submitted', submission_text=?, submission_url=?, submitted_at=datetime('now'),
              updated_at=datetime('now') WHERE id=?`)
    .run(text.slice(0, 3000), url.slice(0, 500), jobId);
  notify(job.requester_id, 'delivered',
    `Work delivered for "${job.title}". Approve it or ask for changes within ${cfg.AUTO_RELEASE_DAYS} days, otherwise it is approved automatically${online() ? ' and the payment is released' : ''}.`,
    `/jobs/${job.id}`);
}

const approveWork = db.transaction((requesterId, jobId) => {
  const job = getJob(jobId);
  if (!job || job.requester_id !== requesterId) fail('Only the job owner can approve.');
  if (job.status !== 'submitted') fail('Nothing to approve yet.');
  releaseEscrow(job, 'client');
});

// how: 'client' (approved) | 'admin' (dispute decision) | 'auto' (client did not respond)
function releaseEscrow(job, how) {
  // Only money CampusWork actually holds (a Razorpay payment) can carry a fee or be "released".
  const paidOnline = !!paidPaymentForJob(job.id);
  const fee = paidOnline ? Math.round(job.agreed_price * cfg.FEE_PERCENT / 100) : 0;
  const payout = job.agreed_price - fee;
  db.prepare(`UPDATE jobs SET status='completed', escrow_status='released', fee=?, payout=?, auto_released=?,
              updated_at=datetime('now') WHERE id=?`).run(fee, payout, how === 'auto' ? 1 : 0, job.id);
  if (paidOnline) {
    db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,?, 'payout', ?)")
      .run(job.id, job.helper_id, payout);
    db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,NULL, 'platform_fee', ?)")
      .run(job.id, fee);
  }

  const link = `/jobs/${job.id}`;
  const why = { client: 'The client approved your work', admin: 'An admin resolved the dispute in your favour',
    auto: `The client did not respond within ${cfg.AUTO_RELEASE_DAYS} days of delivery` }[how];
  if (paidOnline) {
    notify(job.helper_id, 'released', `${why} on "${job.title}". ₹${payout} released to you (after the ${cfg.FEE_PERCENT}% fee).`, link);
    if (how === 'auto') notify(job.requester_id, 'released', `"${job.title}" was auto-approved after ${cfg.AUTO_RELEASE_DAYS} days without a response, and the payment was released.`, link);
    if (how === 'admin') notify(job.requester_id, 'dispute', `The dispute on "${job.title}" was resolved: payment released to the helper.`, link);
  } else {
    notify(job.helper_id, 'released', `${why} on "${job.title}". The client should now pay you ₹${payout} directly.`, link);
    if (how === 'client') notify(job.requester_id, 'pay_helper', `You approved "${job.title}". Please pay the helper ₹${payout} directly (UPI or cash).`, link);
    if (how === 'auto') notify(job.requester_id, 'released', `"${job.title}" was auto-approved after ${cfg.AUTO_RELEASE_DAYS} days without a response. Please pay the helper ₹${payout} directly.`, link);
    if (how === 'admin') notify(job.requester_id, 'dispute', `The dispute on "${job.title}" was resolved in the helper's favour. Please pay them ₹${payout} directly.`, link);
  }
  notifyReferrersOfFirstJob(job);
}

// Tell a referrer when someone they referred completes their first job (either side).
function notifyReferrersOfFirstJob(job) {
  for (const uid of [job.requester_id, job.helper_id]) {
    const u = db.prepare('SELECT name, referred_by FROM users WHERE id=?').get(uid);
    if (!u || !u.referred_by) continue;
    const n = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='completed' AND (helper_id=? OR requester_id=?)").get(uid, uid).n;
    if (n === 1) notify(u.referred_by, 'referral', `${u.name}, whom you referred, completed their first job.`, '/dashboard#referrals');
  }
}

function refundEscrow(job) {
  db.prepare(`UPDATE jobs SET status='cancelled', escrow_status='refunded', updated_at=datetime('now') WHERE id=?`).run(job.id);
  // Real money: flag the Razorpay payment so an admin refunds it (Dashboard → Payments → Refund).
  const changed = db.prepare(`UPDATE payments SET status='refund_due', note='Dispute decided for the client.', updated_at=datetime('now')
              WHERE job_id=? AND status='paid'`).run(job.id).changes;
  const link = `/jobs/${job.id}`;
  if (changed) {
    db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,?, 'refund', ?)")
      .run(job.id, job.requester_id, job.agreed_price);
    notifyAdmins('refund_due', `Refund due for job #${job.id} (dispute decided for the client).`, '/admin');
    notify(job.requester_id, 'dispute', `The dispute on "${job.title}" was resolved: ₹${job.agreed_price} refunded to you.`, link);
    notify(job.helper_id, 'dispute', `The dispute on "${job.title}" was resolved: the client was refunded.`, link);
  } else {
    notify(job.requester_id, 'dispute', `The dispute on "${job.title}" was resolved in your favour: you don't owe the helper anything.`, link);
    notify(job.helper_id, 'dispute', `The dispute on "${job.title}" was resolved in the client's favour: no payment is due.`, link);
  }
}

function markRefunded(paymentId) {
  const r = db.prepare("UPDATE payments SET status='refunded', updated_at=datetime('now') WHERE id=? AND status='refund_due'").run(paymentId);
  if (!r.changes) fail('That payment is not awaiting a refund.');
}

// ---------- auto-release ----------

const autoReleaseAt = job => (job.status === 'submitted' && job.submitted_at)
  ? new Date(parseSqlTime(job.submitted_at) + cfg.AUTO_RELEASE_DAYS * DAY_MS) : null;

const autoReleaseOne = db.transaction((jobId, cutoff) => {
  const job = db.prepare("SELECT * FROM jobs WHERE id=? AND status='submitted' AND submitted_at <= ?").get(jobId, cutoff);
  if (!job) return false;
  releaseEscrow(job, 'auto');
  return true;
});

// Releases every delivery the client has left unanswered for AUTO_RELEASE_DAYS. Returns how many.
function autoReleaseDue(now = Date.now()) {
  const cutoff = sqlTime(now - cfg.AUTO_RELEASE_DAYS * DAY_MS);
  const due = db.prepare("SELECT id FROM jobs WHERE status='submitted' AND submitted_at IS NOT NULL AND submitted_at <= ?").all(cutoff);
  return due.filter(j => autoReleaseOne(j.id, cutoff)).length;
}

// Same check for a single job, so a page view or a late client action sees the up-to-date state
// even between scheduler runs.
function autoReleaseIfDue(jobId, now = Date.now()) {
  return autoReleaseOne(jobId, sqlTime(now - cfg.AUTO_RELEASE_DAYS * DAY_MS));
}

function requestRevision(requesterId, jobId, note) {
  autoReleaseIfDue(jobId);
  const job = getJob(jobId);
  if (!job || job.requester_id !== requesterId) fail('Only the job owner can request a revision.');
  if (job.status !== 'submitted') fail('There is no submitted work to revise.');
  if (job.revision_count >= cfg.MAX_REVISIONS) fail('Revision limit reached. You can approve the work or open a dispute.');
  const body = (note || '').trim();
  if (body.length < 5) fail('Tell the helper what needs to change.');
  db.prepare(`UPDATE jobs SET status='in_progress', revision_count=revision_count+1, updated_at=datetime('now') WHERE id=?`).run(jobId);
  db.prepare('INSERT INTO messages (job_id, sender_id, body) VALUES (?,?,?)')
    .run(jobId, requesterId, `Revision requested: ${body}`.slice(0, 2000));
  notify(job.helper_id, 'revision', `The client asked for changes on "${job.title}": ${body}`, `/jobs/${job.id}`);
}

function openDispute(userId, jobId, reason) {
  autoReleaseIfDue(jobId);
  const job = getJob(jobId);
  if (!job) fail('Job not found.');
  if (userId !== job.requester_id && userId !== job.helper_id) fail('Not your job.');
  if (!['in_progress', 'submitted'].includes(job.status)) fail('A dispute can only be opened on active jobs.');
  const text = (reason || '').trim();
  if (text.length < 10) fail('Please explain the problem (at least 10 characters).');
  db.prepare(`UPDATE jobs SET status='disputed', dispute_reason=?, updated_at=datetime('now') WHERE id=?`)
    .run(text.slice(0, 2000), jobId);
  const other = userId === job.requester_id ? job.helper_id : job.requester_id;
  notify(other, 'dispute', `A dispute was opened on "${job.title}". An admin will review it${online() ? '; the money stays in escrow' : '. Hold off on any payment until it is decided'}.`, `/jobs/${job.id}`);
  notifyAdmins('dispute', `New dispute on job #${job.id}: "${job.title}".`, '/admin');
}

const resolveDispute = db.transaction((jobId, decision) => {
  const job = getJob(jobId);
  if (!job || job.status !== 'disputed') fail('Job is not in dispute.');
  if (decision === 'release') releaseEscrow(job, 'admin');
  else if (decision === 'refund') refundEscrow(job);
  else fail('Unknown decision.');
});

function cancelOpenJob(requesterId, jobId) {
  const job = getJob(jobId);
  if (!job || job.requester_id !== requesterId) fail('Only the job owner can cancel.');
  if (job.status !== 'open') fail('Only open jobs can be cancelled. Use a dispute for active jobs.');
  db.prepare("UPDATE jobs SET status='cancelled', updated_at=datetime('now') WHERE id=?").run(jobId);
}

function postMessage(userId, jobId, body) {
  const job = getJob(jobId);
  if (!job) fail('Job not found.');
  if (userId !== job.requester_id && userId !== job.helper_id) fail('Only the client and hired helper can chat.');
  const text = (body || '').trim();
  if (!text) fail('Message is empty.');
  db.prepare('INSERT INTO messages (job_id, sender_id, body) VALUES (?,?,?)').run(jobId, userId, text.slice(0, 2000));
  const other = userId === job.requester_id ? job.helper_id : job.requester_id;
  notify(other, 'message', `New message on "${job.title}".`, `/jobs/${job.id}#chat`);
}

function addReview(userId, jobId, f) {
  const job = getJob(jobId);
  if (!job || job.status !== 'completed') fail('You can review only after the job is completed.');
  if (userId !== job.requester_id && userId !== job.helper_id) fail('Not your job.');
  const rating = parseInt(f.rating, 10);
  if (!(rating >= 1 && rating <= 5)) fail('Rating must be 1 to 5.');
  const reviewee = userId === job.requester_id ? job.helper_id : job.requester_id;
  try {
    db.prepare('INSERT INTO reviews (job_id, reviewer_id, reviewee_id, rating, comment) VALUES (?,?,?,?,?)')
      .run(jobId, userId, reviewee, rating, (f.comment || '').trim().slice(0, 1000));
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) fail('You already reviewed this job.');
    throw e;
  }
  notify(reviewee, 'review', `You received a ${rating}★ review for "${job.title}".`, `/jobs/${job.id}`);
}

function requestBadge(userId, f) {
  requireCollegeEmail(userId, 'Requesting a skill badge');
  if (!cfg.CATEGORIES.includes(f.domain)) fail('Pick a valid skill domain.');
  const url = (f.portfolio_url || '').trim();
  if (!/^https?:\/\//i.test(url)) fail('Add a portfolio / GitHub / Drive link starting with http(s)://');
  const note = (f.note || '').trim().slice(0, 800);
  const existing = db.prepare('SELECT * FROM badges WHERE user_id=? AND domain=?').get(userId, f.domain);
  if (existing && existing.status === 'approved') fail('You already have this badge.');
  if (existing) {
    db.prepare("UPDATE badges SET portfolio_url=?, note=?, status='pending' WHERE id=?").run(url.slice(0, 500), note, existing.id);
  } else {
    db.prepare('INSERT INTO badges (user_id, domain, portfolio_url, note) VALUES (?,?,?,?)').run(userId, f.domain, url.slice(0, 500), note);
  }
  const who = db.prepare('SELECT name FROM users WHERE id=?').get(userId);
  notifyAdmins('badge', `${who.name} requested a "${f.domain}" badge. Review it in the admin panel.`, '/admin');
}

function decideBadge(badgeId, decision) {
  const b = db.prepare('SELECT * FROM badges WHERE id=?').get(badgeId);
  if (!b) fail('Badge request not found.');
  const status = decision === 'approve' ? 'approved' : 'rejected';
  db.prepare('UPDATE badges SET status=? WHERE id=?').run(status, badgeId);
  notify(b.user_id, 'badge', status === 'approved'
    ? `Your "${b.domain}" badge was approved. You can now send proposals on ${b.domain} jobs.`
    : `Your "${b.domain}" badge request was not approved. You can update your portfolio and request it again.`,
  status === 'approved' ? `/jobs?category=${encodeURIComponent(b.domain)}` : '/profile');
  return status;
}

function userStats(userId) {
  const rating = db.prepare('SELECT ROUND(AVG(rating),1) AS avg, COUNT(*) AS n FROM reviews WHERE reviewee_id=?').get(userId);
  const done = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE helper_id=? AND status='completed'").get(userId).n;
  const earned = db.prepare("SELECT COALESCE(SUM(payout),0) AS s FROM jobs WHERE helper_id=? AND status='completed'").get(userId).s;
  return { avg: rating.avg, reviews: rating.n, completed: done, earned };
}

module.exports = {
  RuleError, rejectProposal, isCollegeEmail, helperLevel, levelFit, isBlockedText, hasApprovedBadge, createJob, createProposal, acceptProposal,
  startPayment, confirmPayment, recordPaymentFailure, paidPaymentForJob, markRefunded,
  submitWork, approveWork, requestRevision, openDispute, resolveDispute, cancelOpenJob,
  autoReleaseDue, autoReleaseIfDue, autoReleaseAt,
  postMessage, addReview, requestBadge, decideBadge, userStats,
  notify, notifyAdmins, unreadCount, listNotifications, openNotification, markAllRead,
  createUser, findReferrer, referralCodeFor, referralStats,
};
