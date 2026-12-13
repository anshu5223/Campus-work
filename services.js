// Business logic lives here (not in routes) so it is easy to test and later move to a real payment gateway.
const db = require('./db');
const cfg = require('./config');

class RuleError extends Error {}
const fail = msg => { throw new RuleError(msg); };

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
  const r = db.prepare(`INSERT INTO jobs (requester_id, title, description, category, kind, budget, deadline)
                        VALUES (?,?,?,?,?,?,?)`)
    .run(userId, title, description, f.category, kind, budget, deadline);
  return r.lastInsertRowid;
}

function createProposal(helperId, jobId, f) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) fail('Job not found.');
  if (job.status !== 'open') fail('This job is no longer open.');
  if (job.requester_id === helperId) fail('You cannot send a proposal on your own job.');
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
}

// Client accepts a proposal and "pays" into escrow (simulated in this MVP).
const acceptProposal = db.transaction((requesterId, proposalId) => {
  const p = db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId);
  if (!p) fail('Proposal not found.');
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(p.job_id);
  if (job.requester_id !== requesterId) fail('Only the job owner can hire.');
  if (job.status !== 'open') fail('This job is no longer open.');
  if (p.status !== 'pending') fail('Proposal is not pending.');
  db.prepare("UPDATE proposals SET status = 'accepted' WHERE id = ?").run(p.id);
  db.prepare("UPDATE proposals SET status = 'rejected' WHERE job_id = ? AND id != ?").run(job.id, p.id);
  db.prepare(`UPDATE jobs SET status='in_progress', helper_id=?, agreed_price=?, escrow_status='held',
              updated_at=datetime('now') WHERE id=?`).run(p.helper_id, p.price, job.id);
  db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,?, 'escrow_hold', ?)")
    .run(job.id, requesterId, p.price);
});

function submitWork(helperId, jobId, f) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || job.helper_id !== helperId) fail('Only the hired helper can submit work.');
  if (job.status !== 'in_progress') fail('Work can only be submitted while the job is in progress.');
  const text = (f.submission_text || '').trim();
  const url = (f.submission_url || '').trim();
  if (!text && !url) fail('Add a note or a link to your delivery.');
  if (url && !/^https?:\/\//i.test(url)) fail('Delivery link must start with http:// or https://');
  db.prepare(`UPDATE jobs SET status='submitted', submission_text=?, submission_url=?, updated_at=datetime('now') WHERE id=?`)
    .run(text.slice(0, 3000), url.slice(0, 500), jobId);
}

const approveWork = db.transaction((requesterId, jobId) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || job.requester_id !== requesterId) fail('Only the job owner can approve.');
  if (job.status !== 'submitted') fail('Nothing to approve yet.');
  releaseEscrow(job);
});

function releaseEscrow(job) {
  const fee = Math.round(job.agreed_price * cfg.FEE_PERCENT / 100);
  const payout = job.agreed_price - fee;
  db.prepare(`UPDATE jobs SET status='completed', escrow_status='released', fee=?, payout=?,
              updated_at=datetime('now') WHERE id=?`).run(fee, payout, job.id);
  db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,?, 'payout', ?)")
    .run(job.id, job.helper_id, payout);
  db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,NULL, 'platform_fee', ?)")
    .run(job.id, fee);
}

function refundEscrow(job) {
  db.prepare(`UPDATE jobs SET status='cancelled', escrow_status='refunded', updated_at=datetime('now') WHERE id=?`).run(job.id);
  db.prepare("INSERT INTO transactions (job_id, user_id, type, amount) VALUES (?,?, 'refund', ?)")
    .run(job.id, job.requester_id, job.agreed_price);
}

function requestRevision(requesterId, jobId, note) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || job.requester_id !== requesterId) fail('Only the job owner can request a revision.');
  if (job.status !== 'submitted') fail('There is no submitted work to revise.');
  if (job.revision_count >= cfg.MAX_REVISIONS) fail('Revision limit reached. You can approve the work or open a dispute.');
  const body = (note || '').trim();
  if (body.length < 5) fail('Tell the helper what needs to change.');
  db.prepare(`UPDATE jobs SET status='in_progress', revision_count=revision_count+1, updated_at=datetime('now') WHERE id=?`).run(jobId);
  db.prepare('INSERT INTO messages (job_id, sender_id, body) VALUES (?,?,?)')
    .run(jobId, requesterId, `Revision requested: ${body}`.slice(0, 2000));
}

function openDispute(userId, jobId, reason) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) fail('Job not found.');
  if (userId !== job.requester_id && userId !== job.helper_id) fail('Not your job.');
  if (!['in_progress', 'submitted'].includes(job.status)) fail('A dispute can only be opened on active jobs.');
  const text = (reason || '').trim();
  if (text.length < 10) fail('Please explain the problem (at least 10 characters).');
  db.prepare(`UPDATE jobs SET status='disputed', dispute_reason=?, updated_at=datetime('now') WHERE id=?`)
    .run(text.slice(0, 2000), jobId);
}

const resolveDispute = db.transaction((jobId, decision) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || job.status !== 'disputed') fail('Job is not in dispute.');
  if (decision === 'release') releaseEscrow(job);
  else if (decision === 'refund') refundEscrow(job);
  else fail('Unknown decision.');
});

function cancelOpenJob(requesterId, jobId) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || job.requester_id !== requesterId) fail('Only the job owner can cancel.');
  if (job.status !== 'open') fail('Only open jobs can be cancelled. Use a dispute for active jobs.');
  db.prepare("UPDATE jobs SET status='cancelled', updated_at=datetime('now') WHERE id=?").run(jobId);
}

function postMessage(userId, jobId, body) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) fail('Job not found.');
  if (userId !== job.requester_id && userId !== job.helper_id) fail('Only the client and hired helper can chat.');
  const text = (body || '').trim();
  if (!text) fail('Message is empty.');
  db.prepare('INSERT INTO messages (job_id, sender_id, body) VALUES (?,?,?)').run(jobId, userId, text.slice(0, 2000));
}

function addReview(userId, jobId, f) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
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
}

function requestBadge(userId, f) {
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
}

function userStats(userId) {
  const rating = db.prepare('SELECT ROUND(AVG(rating),1) AS avg, COUNT(*) AS n FROM reviews WHERE reviewee_id=?').get(userId);
  const done = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE helper_id=? AND status='completed'").get(userId).n;
  const earned = db.prepare("SELECT COALESCE(SUM(payout),0) AS s FROM jobs WHERE helper_id=? AND status='completed'").get(userId).s;
  return { avg: rating.avg, reviews: rating.n, completed: done, earned };
}

module.exports = {
  RuleError, isBlockedText, hasApprovedBadge, createJob, createProposal, acceptProposal,
  submitWork, approveWork, requestRevision, openDispute, resolveDispute, cancelOpenJob,
  postMessage, addReview, requestBadge, userStats,
};
