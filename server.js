const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');

const db = require('./db');
const cfg = require('./config');
const svc = require('./services');
const skillcheck = require('./skillcheck');
const gateway = require('./payments');
const SqliteStore = require('./sessionstore');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Razorpay webhook (server-to-server: no session, no CSRF, needs the raw body) ----------
// Dashboard → Settings → Webhooks: URL https://<your-host>/webhooks/razorpay, events
// payment.captured, order.paid and payment.failed, secret = RAZORPAY_WEBHOOK_SECRET.
app.post('/webhooks/razorpay', express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
  if (!gateway.webhookEnabled()) return res.status(404).json({ error: 'Razorpay webhooks are not configured.' });
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!gateway.verifyWebhookSignature(raw, req.get('x-razorpay-signature'))) return res.status(400).json({ error: 'Invalid signature.' });
  let evt;
  try { evt = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON.' }); }
  const payment = evt.payload?.payment?.entity;
  try {
    if (['payment.captured', 'order.paid'].includes(evt.event) && payment?.order_id) {
      svc.confirmPayment({ orderId: payment.order_id, paymentId: payment.id, amountPaise: payment.amount });
    } else if (evt.event === 'payment.failed' && payment?.order_id) {
      svc.recordPaymentFailure(payment.order_id, payment.error_description);
    }
  } catch (e) {
    // Not ours / not actionable (unknown order, amount mismatch): acknowledge so Razorpay stops retrying.
    if (e instanceof svc.RuleError) { console.warn('Razorpay webhook ignored:', e.message); return res.json({ ok: true, ignored: e.message }); }
    console.error('Razorpay webhook error:', e);
    return res.status(500).json({ error: 'Internal error.' }); // Razorpay will retry
  }
  res.json({ ok: true });
});

// Health check for the hosting platform (Render pings this to know the app is up).
app.get('/healthz', (req, res) => {
  db.prepare('SELECT 1').get();
  res.json({ ok: true });
});

app.use(session({
  store: new SqliteStore(),
  secret: cfg.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 1000 * 60 * 60 * 24 * 7 },
}));

// ---------- per-request helpers ----------
app.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  res.locals.cfg = cfg;
  res.locals.user = req.session.userId
    ? db.prepare('SELECT id, name, email, role, college FROM users WHERE id = ?').get(req.session.userId) || null
    : null;
  if (req.session.userId && !res.locals.user) delete req.session.userId; // user was deleted
  res.locals.unread = res.locals.user ? svc.unreadCount(res.locals.user.id) : 0;
  res.locals.paymentsLive = gateway.isEnabled();
  res.locals.paymentsTestMode = gateway.isEnabled() && gateway.isTestMode();
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.inr = n => '₹' + Number(n || 0).toLocaleString('en-IN');
  res.locals.ago = ts => {
    const s = Math.max(0, (Date.now() - new Date(ts.replace(' ', 'T') + 'Z').getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return Math.floor(s / 86400) + ' d ago';
  };
  res.locals.fmtDate = d => new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST';
  next();
});

// CSRF protection for every POST
app.use((req, res, next) => {
  if (req.method === 'POST' && (req.body || {})._csrf !== req.session.csrf) {
    return res.status(403).render('error', { title: 'Session expired', message: 'Your form expired. Go back, refresh the page and try again.' });
  }
  next();
});

const flash = (req, type, text) => { req.session.flash = { type, text }; };
const requireLogin = (req, res, next) => {
  if (!res.locals.user) { flash(req, 'error', 'Please log in first.'); req.session.returnTo = req.originalUrl; return res.redirect('/login'); }
  next();
};
const requireAdmin = (req, res, next) => {
  if (!res.locals.user || res.locals.user.role !== 'admin') return res.status(403).render('error', { title: 'Not allowed', message: 'Admins only.' });
  next();
};
// Wrap a handler: RuleError -> flash message + redirect back, anything else -> 500
const act = (fn, fallback) => (req, res, next) => {
  try {
    const r = fn(req, res);
    if (!res.headersSent) res.redirect(r || (typeof fallback === 'function' ? fallback(req) : fallback) || req.get('referer') || '/');
  } catch (e) {
    if (e instanceof svc.RuleError) { flash(req, 'error', e.message); return res.redirect(req.get('referer') || '/'); }
    next(e);
  }
};

// ---------- public pages ----------
app.get('/', (req, res) => {
  const jobs = db.prepare(`SELECT j.*, u.name AS requester_name,
      (SELECT COUNT(*) FROM proposals p WHERE p.job_id = j.id) AS proposal_count
      FROM jobs j JOIN users u ON u.id = j.requester_id
      WHERE j.status = 'open' ORDER BY j.id DESC LIMIT 6`).all();
  const stats = {
    helpers: db.prepare("SELECT COUNT(DISTINCT user_id) n FROM badges WHERE status='approved'").get().n,
    jobs: db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='completed'").get().n,
  };
  res.render('home', { title: 'CampusWork', jobs, stats });
});

// ---------- auth ----------
const loginAttempts = new Map(); // key -> {n, t}
function tooManyAttempts(key) {
  const rec = loginAttempts.get(key);
  if (!rec || Date.now() - rec.t > 15 * 60 * 1000) return false;
  return rec.n >= 10;
}
function noteAttempt(key, ok) {
  if (ok) return loginAttempts.delete(key);
  const rec = loginAttempts.get(key);
  if (!rec || Date.now() - rec.t > 15 * 60 * 1000) loginAttempts.set(key, { n: 1, t: Date.now() });
  else rec.n++;
}

app.get('/signup', (req, res) => res.render('signup', { title: 'Sign up', form: { ref: String(req.query.ref || '').slice(0, 20) } }));
app.post('/signup', (req, res) => {
  const f = req.body;
  const name = (f.name || '').trim();
  const email = (f.email || '').trim().toLowerCase();
  const college = (f.college || '').trim();
  const password = f.password || '';
  const ref = (f.ref || '').trim().toUpperCase().slice(0, 20);
  const errors = [];
  if (name.length < 2 || name.length > 60) errors.push('Enter your name (2–60 characters).');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) errors.push('Enter a valid email.');
  if (password.length < cfg.PASSWORD_MIN) errors.push(`Password must be at least ${cfg.PASSWORD_MIN} characters.`);
  if (f.terms !== 'on') errors.push('Please accept the community rules.');
  if (ref && !svc.findReferrer(ref)) errors.push('That referral code does not exist. Check it or leave the field empty.');
  if (!errors.length && db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) errors.push('An account with this email already exists.');
  if (errors.length) return res.status(400).render('signup', { title: 'Sign up', form: { name, email, college, ref }, errors });
  const userId = svc.createUser({ name, email, passwordHash: bcrypt.hashSync(password, 10), college: college.slice(0, 100), referralCode: ref });
  req.session.regenerate(err => {
    if (err) throw err;
    req.session.userId = userId;
    flash(req, 'ok', 'Welcome to CampusWork! Request a skill badge to start applying for jobs.');
    res.redirect('/profile');
  });
});

app.get('/login', (req, res) => res.render('login', { title: 'Log in', form: {} }));
app.post('/login', (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const key = `${req.ip}|${email}`;
  if (tooManyAttempts(key)) return res.status(429).render('login', { title: 'Log in', form: { email }, errors: ['Too many attempts. Try again in 15 minutes.'] });
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const ok = u && bcrypt.compareSync(req.body.password || '', u.password_hash);
  noteAttempt(key, !!ok);
  if (!ok) return res.status(401).render('login', { title: 'Log in', form: { email }, errors: ['Wrong email or password.'] });
  const back = req.session.returnTo && req.session.returnTo.startsWith('/') ? req.session.returnTo : '/dashboard';
  req.session.regenerate(err => {
    if (err) throw err;
    req.session.userId = u.id;
    res.redirect(back);
  });
});
app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

// ---------- jobs ----------
app.get('/jobs', (req, res) => {
  const q = (req.query.q || '').trim();
  const category = cfg.CATEGORIES.includes(req.query.category) ? req.query.category : '';
  const kind = ['project_help', 'startup_work'].includes(req.query.kind) ? req.query.kind : '';
  const where = ["j.status = 'open'"]; const args = [];
  if (q) { where.push('(j.title LIKE ? OR j.description LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  if (category) { where.push('j.category = ?'); args.push(category); }
  if (kind) { where.push('j.kind = ?'); args.push(kind); }
  const jobs = db.prepare(`SELECT j.*, u.name AS requester_name,
      (SELECT COUNT(*) FROM proposals p WHERE p.job_id = j.id) AS proposal_count
      FROM jobs j JOIN users u ON u.id = j.requester_id
      WHERE ${where.join(' AND ')} ORDER BY j.id DESC LIMIT 100`).all(...args);
  res.render('jobs', { title: 'Browse jobs', jobs, q, category, kind });
});

app.get('/jobs/new', requireLogin, (req, res) => res.render('job_new', { title: 'Post a job', form: {} }));
app.post('/jobs', requireLogin, (req, res, next) => {
  try {
    const id = svc.createJob(res.locals.user.id, req.body);
    flash(req, 'ok', 'Job posted. Helpers with a matching badge can now send proposals.');
    res.redirect('/jobs/' + id);
  } catch (e) {
    if (e instanceof svc.RuleError) return res.status(400).render('job_new', { title: 'Post a job', form: req.body, errors: [e.message] });
    next(e);
  }
});

app.get('/jobs/:id', (req, res) => {
  svc.autoReleaseIfDue(+req.params.id);
  const job = db.prepare(`SELECT j.*, r.name AS requester_name, h.name AS helper_name
      FROM jobs j JOIN users r ON r.id = j.requester_id LEFT JOIN users h ON h.id = j.helper_id WHERE j.id = ?`).get(req.params.id);
  if (!job) return res.status(404).render('error', { title: 'Not found', message: 'That job does not exist.' });
  const me = res.locals.user;
  const isOwner = !!me && me.id === job.requester_id;
  const isHelper = !!me && me.id === job.helper_id;
  const proposals = db.prepare(`SELECT p.*, u.name AS helper_name FROM proposals p JOIN users u ON u.id = p.helper_id
      WHERE p.job_id = ? ORDER BY p.id`).all(job.id);
  proposals.forEach(p => { p.stats = svc.userStats(p.helper_id); p.fit = svc.levelFit(p.helper_id, job); });
  const myProposal = me ? proposals.find(p => p.helper_id === me.id) : null;
  const messages = (isOwner || isHelper)
    ? db.prepare(`SELECT m.*, u.name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.job_id = ? ORDER BY m.id`).all(job.id) : [];
  const reviews = db.prepare(`SELECT rv.*, u.name AS reviewer_name FROM reviews rv JOIN users u ON u.id = rv.reviewer_id WHERE rv.job_id = ?`).all(job.id);
  const myReview = me ? reviews.find(r => r.reviewer_id === me.id) : null;
  const canApply = !!me && !isOwner && job.status === 'open' && !myProposal;
  const hasBadge = me ? svc.hasApprovedBadge(me.id, job.category) : false;
  const myFit = me && hasBadge ? svc.levelFit(me.id, job) : null;
  const canSeeMoney = isOwner || isHelper || (!!me && me.role === 'admin');
  res.render('job', {
    title: job.title, job, isOwner, isHelper,
    autoReleaseAt: svc.autoReleaseAt(job),
    payment: canSeeMoney ? svc.paidPaymentForJob(job.id) : null,
    paidOnline: !!svc.paidPaymentForJob(job.id), // money held by CampusWork (Razorpay) vs paid directly
    proposals: (isOwner ? proposals : proposals.filter(p => me && p.helper_id === me.id)),
    proposalCount: proposals.length, myProposal, messages, reviews, myReview, canApply, hasBadge, myFit,
  });
});

app.post('/jobs/:id/proposals', requireLogin, act(req => {
  svc.createProposal(res_user(req).id, +req.params.id, req.body);
  flash(req, 'ok', 'Proposal sent.');
}, req => '/jobs/' + req.params.id));

// Hire. With Razorpay keys: create an order and send the client to checkout; the helper is hired
// once the payment is verified. Without keys: direct payment, the helper is hired immediately.
app.post('/proposals/:id/reject', requireLogin, act(req => {
  const jobId = svc.rejectProposal(res_user(req).id, +req.params.id);
  flash(req, 'ok', 'Proposal rejected. The helper has been notified.');
  return '/jobs/' + jobId;
}, '/dashboard'));

app.post('/proposals/:id/accept', requireLogin, async (req, res, next) => {
  const me = res.locals.user;
  const back = req.get('referer') || '/dashboard';
  try {
    if (gateway.isEnabled()) {
      const { payment } = await svc.startPayment(me.id, +req.params.id);
      return res.redirect(`/payments/${payment.id}/checkout`);
    }
    svc.acceptProposal(me.id, +req.params.id);
    const p = db.prepare('SELECT job_id FROM proposals WHERE id = ?').get(req.params.id);
    flash(req, 'ok', 'Helper hired. You pay them directly (UPI or cash) once you approve the work.');
    res.redirect('/jobs/' + p.job_id);
  } catch (e) {
    if (e instanceof svc.RuleError) { flash(req, 'error', e.message); return res.redirect(back); }
    if (gateway.isEnabled()) {
      console.error('Could not create Razorpay order:', e.message);
      flash(req, 'error', 'Could not start the payment. Please try again in a minute.');
      return res.redirect(back);
    }
    next(e);
  }
});

app.get('/payments/:id/checkout', requireLogin, (req, res) => {
  const pay = db.prepare('SELECT * FROM payments WHERE id = ? AND payer_id = ?').get(+req.params.id, res.locals.user.id);
  if (!pay) return res.status(404).render('error', { title: 'Not found', message: 'No such payment.' });
  if (pay.status !== 'created') return res.redirect('/jobs/' + pay.job_id);
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(pay.job_id);
  const helper = db.prepare('SELECT u.name FROM proposals p JOIN users u ON u.id = p.helper_id WHERE p.id = ?').get(pay.proposal_id);
  if (job.status !== 'open') { flash(req, 'error', 'This job is no longer open.'); return res.redirect('/jobs/' + job.id); }
  res.render('checkout', { title: 'Pay & hire', pay, job, helperName: helper.name, keyId: cfg.RAZORPAY_KEY_ID, testMode: gateway.isTestMode() });
});

// Razorpay Checkout success handler posts here. The signature proves the payment is genuine.
app.post('/payments/verify', requireLogin, (req, res) => {
  const orderId = String(req.body.razorpay_order_id || '');
  const paymentId = String(req.body.razorpay_payment_id || '');
  const signature = String(req.body.razorpay_signature || '');
  const pay = orderId ? db.prepare('SELECT job_id FROM payments WHERE order_id = ?').get(orderId) : null;
  const back = pay ? '/jobs/' + pay.job_id : '/dashboard';
  if (!gateway.verifyPaymentSignature({ orderId, paymentId, signature })) {
    flash(req, 'error', 'We could not verify this payment. If money was debited it will be confirmed automatically, or refunded.');
    return res.redirect(back);
  }
  try {
    const r = svc.confirmPayment({ orderId, paymentId, payerId: res.locals.user.id });
    if (r.result === 'refund_due') flash(req, 'error', 'Payment received, but this job was already closed. Your payment will be refunded.');
    else flash(req, 'ok', 'Payment successful. The helper is hired and the money is held in escrow until you approve the work.');
    res.redirect('/jobs/' + r.jobId);
  } catch (e) {
    if (!(e instanceof svc.RuleError)) throw e;
    flash(req, 'error', e.message);
    res.redirect(back);
  }
});

app.post('/jobs/:id/submit', requireLogin, act(req => { svc.submitWork(res_user(req).id, +req.params.id, req.body); flash(req, 'ok', 'Work submitted. Waiting for the client to review.'); }, req => '/jobs/' + req.params.id));
app.post('/jobs/:id/approve', requireLogin, act(req => {
  svc.approveWork(res_user(req).id, +req.params.id);
  flash(req, 'ok', svc.paidPaymentForJob(+req.params.id)
    ? 'Approved. Payment released to the helper. Please leave a review.'
    : 'Approved. Please pay the helper the agreed price directly now, then leave a review.');
}, req => '/jobs/' + req.params.id));
app.post('/jobs/:id/revision', requireLogin, act(req => { svc.requestRevision(res_user(req).id, +req.params.id, req.body.note); flash(req, 'ok', 'Revision requested.'); }, req => '/jobs/' + req.params.id));
app.post('/jobs/:id/dispute', requireLogin, act(req => { svc.openDispute(res_user(req).id, +req.params.id, req.body.reason); flash(req, 'ok', svc.paidPaymentForJob(+req.params.id)
  ? 'Dispute opened. An admin will review it. Money stays in escrow meanwhile.'
  : 'Dispute opened. An admin will review it. Hold off on any payment until it is decided.'); }, req => '/jobs/' + req.params.id));
app.post('/jobs/:id/cancel', requireLogin, act(req => { svc.cancelOpenJob(res_user(req).id, +req.params.id); flash(req, 'ok', 'Job cancelled.'); }, '/dashboard'));
app.post('/jobs/:id/messages', requireLogin, act(req => { svc.postMessage(res_user(req).id, +req.params.id, req.body.body); }, req => '/jobs/' + req.params.id + '#chat'));
app.post('/jobs/:id/review', requireLogin, act(req => { svc.addReview(res_user(req).id, +req.params.id, req.body); flash(req, 'ok', 'Thanks for the review.'); }, req => '/jobs/' + req.params.id));

function res_user(req) { return req.res.locals.user; }

// ---------- notifications ----------
app.get('/notifications', requireLogin, (req, res) => {
  res.render('notifications', { title: 'Notifications', items: svc.listNotifications(res.locals.user.id) });
});
app.get('/notifications/:id', requireLogin, (req, res) => {
  res.redirect(svc.openNotification(res.locals.user.id, +req.params.id) || '/notifications');
});
app.post('/notifications/read-all', requireLogin, act(req => { svc.markAllRead(res_user(req).id); }, '/notifications'));

// ---------- dashboard & profiles ----------
app.get('/dashboard', requireLogin, (req, res) => {
  const me = res.locals.user;
  const posted = db.prepare(`SELECT j.*, (SELECT COUNT(*) FROM proposals p WHERE p.job_id = j.id AND p.status='pending') AS pending
      FROM jobs j WHERE requester_id = ? ORDER BY id DESC`).all(me.id);
  const working = db.prepare(`SELECT j.*, u.name AS requester_name FROM jobs j JOIN users u ON u.id = j.requester_id
      WHERE j.helper_id = ? ORDER BY j.id DESC`).all(me.id);
  const applied = db.prepare(`SELECT p.*, j.title, j.status AS job_status, j.helper_id FROM proposals p JOIN jobs j ON j.id = p.job_id
      WHERE p.helper_id = ? AND p.status != 'accepted' ORDER BY p.id DESC LIMIT 20`).all(me.id);
  const badges = db.prepare('SELECT * FROM badges WHERE user_id = ? ORDER BY id').all(me.id);
  const referrals = svc.referralStats(me.id);
  const referralLink = `${req.protocol}://${req.get('host')}/signup?ref=${encodeURIComponent(referrals.code)}`;
  res.render('dashboard', { title: 'Dashboard', posted, working, applied, badges, stats: svc.userStats(me.id), referrals, referralLink });
});

app.get('/u/:id', (req, res) => {
  const u = db.prepare('SELECT id, name, college, bio, created_at FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).render('error', { title: 'Not found', message: 'No such user.' });
  const badges = db.prepare("SELECT domain, portfolio_url FROM badges WHERE user_id = ? AND status = 'approved'").all(u.id);
  const reviews = db.prepare(`SELECT rv.*, x.name AS reviewer_name FROM reviews rv JOIN users x ON x.id = rv.reviewer_id
      WHERE rv.reviewee_id = ? ORDER BY rv.id DESC LIMIT 10`).all(u.id);
  res.render('profile', { title: u.name, p: u, badges, reviews, stats: svc.userStats(u.id) });
});

app.get('/profile', requireLogin, (req, res) => {
  const me = db.prepare('SELECT id, name, college, bio FROM users WHERE id = ?').get(res.locals.user.id);
  const badges = db.prepare('SELECT * FROM badges WHERE user_id = ? ORDER BY id').all(me.id);
  res.render('profile_edit', { title: 'Edit profile', me, badges });
});
app.post('/profile', requireLogin, act(req => {
  const name = (req.body.name || '').trim();
  if (name.length < 2 || name.length > 60) throw new svc.RuleError('Enter your name (2–60 characters).');
  db.prepare('UPDATE users SET name=?, college=?, bio=? WHERE id=?')
    .run(name, (req.body.college || '').trim().slice(0, 100), (req.body.bio || '').trim().slice(0, 600), res_user(req).id);
  flash(req, 'ok', 'Profile saved.');
}, '/profile'));
app.post('/badges', requireLogin, act(req => {
  const me = res_user(req).id;
  svc.requestBadge(me, req.body);
  const b = db.prepare('SELECT id FROM badges WHERE user_id = ? AND domain = ?').get(me, req.body.domain);
  if (b) skillcheck.checkInBackground(b.id); // runs after the response; the admin sees the suggestion on /admin
  flash(req, 'ok', 'Badge request sent. An admin will review your portfolio.');
}, '/profile'));

// ---------- admin ----------
app.get('/admin', requireAdmin, (req, res) => {
  const pendingBadges = db.prepare(`SELECT b.*, u.name, u.email FROM badges b JOIN users u ON u.id = b.user_id WHERE b.status='pending' ORDER BY b.id`).all();
  const disputes = db.prepare(`SELECT j.*, r.name AS requester_name, h.name AS helper_name,
      EXISTS (SELECT 1 FROM payments p WHERE p.job_id = j.id AND p.status = 'paid') AS paid_online FROM jobs j
      JOIN users r ON r.id=j.requester_id LEFT JOIN users h ON h.id=j.helper_id WHERE j.status='disputed' ORDER BY j.id`).all();
  const totals = {
    users: db.prepare('SELECT COUNT(*) n FROM users').get().n,
    jobs: db.prepare('SELECT COUNT(*) n FROM jobs').get().n,
    completed: db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='completed'").get().n,
    gmv: db.prepare("SELECT COALESCE(SUM(agreed_price),0) s FROM jobs WHERE status='completed'").get().s,
    fees: db.prepare("SELECT COALESCE(SUM(fee),0) s FROM jobs WHERE status='completed'").get().s,
  };
  const refunds = db.prepare(`SELECT p.*, u.name AS payer_name, u.email AS payer_email, j.title FROM payments p
      JOIN users u ON u.id = p.payer_id JOIN jobs j ON j.id = p.job_id WHERE p.status = 'refund_due' ORDER BY p.id`).all();
  pendingBadges.forEach(b => { b.report = skillcheck.parseReport(b.ai_report); });
  res.render('admin', { title: 'Admin', pendingBadges, disputes, totals, refunds });
});
app.post('/admin/badges/:id/recheck', requireAdmin, async (req, res, next) => {
  try {
    await skillcheck.runCheck(+req.params.id);
    flash(req, 'ok', 'Skill check updated.');
    res.redirect('/admin');
  } catch (e) { next(e); }
});
app.post('/admin/badges/:id', requireAdmin, act(req => {
  const status = svc.decideBadge(+req.params.id, req.body.decision);
  flash(req, 'ok', `Badge ${status}.`);
}, '/admin'));
app.post('/admin/payments/:id/refunded', requireAdmin, act(req => {
  svc.markRefunded(+req.params.id);
  flash(req, 'ok', 'Marked as refunded.');
}, '/admin'));
app.post('/admin/jobs/:id/resolve', requireAdmin, act(req => {
  svc.resolveDispute(+req.params.id, req.body.decision);
  flash(req, 'ok', 'Dispute resolved.');
}, '/admin'));

// ---------- errors ----------
app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'Page not found.' }));
app.use((err, req, res, next) => { // eslint-disable-line
  console.error(err);
  res.status(500).render('error', { title: 'Something broke', message: 'Unexpected error. Please try again.' });
});

// ---------- bootstrap ----------
function ensureAdmin() {
  if (!cfg.ADMIN_EMAIL || !cfg.ADMIN_PASSWORD) return;
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(cfg.ADMIN_EMAIL)) return;
  db.prepare("INSERT INTO users (name, email, password_hash, role, college) VALUES ('Admin', ?, ?, 'admin', '')")
    .run(cfg.ADMIN_EMAIL, bcrypt.hashSync(cfg.ADMIN_PASSWORD, 10));
  console.log('Admin account created for', cfg.ADMIN_EMAIL);
}
ensureAdmin();

// Release escrow for deliveries the client left unanswered for AUTO_RELEASE_DAYS.
function runAutoRelease() {
  try {
    const n = svc.autoReleaseDue();
    if (n) console.log(`Auto-released payment on ${n} job(s) after ${cfg.AUTO_RELEASE_DAYS} days without a client response.`);
  } catch (e) { console.error('Auto-release failed:', e); }
}

if (require.main === module) {
  if (cfg.SESSION_SECRET === 'dev-only-secret-change-me') console.warn('WARNING: using the default SESSION_SECRET. Set SESSION_SECRET before deploying.');
  if (gateway.isEnabled()) {
    console.log(`Payments: Razorpay ${gateway.isTestMode() ? 'TEST' : 'LIVE'} mode.`
      + (gateway.webhookEnabled() ? '' : ' Set RAZORPAY_WEBHOOK_SECRET to receive webhooks.'));
  } else {
    console.log('Payments: direct (clients pay helpers by UPI/cash after approval; set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET for escrow).');
  }
  runAutoRelease();
  setInterval(runAutoRelease, 15 * 60 * 1000);
  app.listen(cfg.PORT, () => console.log(`CampusWork running on http://localhost:${cfg.PORT}`));
}

module.exports = app;
