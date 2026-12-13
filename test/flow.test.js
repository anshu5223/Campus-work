const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

// Configure BEFORE loading the app
process.env.DB_FILE = path.join(os.tmpdir(), `campuswork-test-${process.pid}.db`);
process.env.ALLOWED_DOMAINS = 'test.edu';
process.env.ADMIN_EMAIL = 'admin@test.edu';
process.env.ADMIN_PASSWORD = 'adminpass123';
process.env.FEE_PERCENT = '10';

const app = require('../server');
const db = require('../db');
const svc = require('../services');

let server, base;
test.before(async () => {
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); db.close(); });

class Client {
  constructor() { this.cookie = ''; }
  async req(method, url, form) {
    const headers = { cookie: this.cookie };
    let body;
    if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    const res = await fetch(base + url, { method, headers, body, redirect: 'manual' });
    const sc = res.headers.getSetCookie?.() || [];
    if (sc.length) this.cookie = sc.map(c => c.split(';')[0]).join('; ');
    return res;
  }
  async csrf(url = '/login') {
    const html = await (await this.req('GET', url)).text();
    return /name="_csrf" value="([a-f0-9]+)"/.exec(html)?.[1];
  }
  // POST a form (fetching a CSRF token from `from` first). Returns {status, location, text}
  async post(url, form, from) {
    const _csrf = await this.csrf(from || '/login');
    const res = await this.req('POST', url, { _csrf, ...form });
    return { status: res.status, location: res.headers.get('location'), text: res.status < 300 ? '' : await res.text() };
  }
  async follow(r) { return (await (await this.req('GET', r.location)).text()); }
}

async function signup(name, email) {
  const c = new Client();
  const r = await c.post('/signup', { name, email, password: 'password123', terms: 'on' }, '/signup');
  assert.equal(r.status, 302, `signup failed for ${email}: ${r.text.slice(0, 300)}`);
  return c;
}

test('signup is limited to allowed college domains', async () => {
  const c = new Client();
  const bad = await c.post('/signup', { name: 'Eve', email: 'eve@gmail.com', password: 'password123', terms: 'on' }, '/signup');
  assert.equal(bad.status, 400);
  assert.match(bad.text, /college email/i);
  const sub = await signup('Sub Domain', 'sd@cs.test.edu'); // subdomains of an allowed domain are fine
  assert.ok(sub);
});

test('POST without a CSRF token is rejected', async () => {
  const c = new Client();
  const res = await c.req('POST', '/login', { email: 'a@test.edu', password: 'x' });
  assert.equal(res.status, 403);
});

test('full escrow flow: badge -> job -> hire -> revision -> approve -> review', async () => {
  const alice = await signup('Alice Client', 'alice@test.edu');
  const bob = await signup('Bob Helper', 'bob@test.edu');
  const admin = new Client();
  assert.equal((await admin.post('/login', { email: 'admin@test.edu', password: 'adminpass123' })).status, 302);

  // Job: blocked wording and missing integrity checkbox are refused
  let r = await alice.post('/jobs', { title: 'Please do my assignment for me', category: 'Web Development', description: 'Write my assignment on databases and I will submit it.', budget: 500, integrity: 'on' }, '/jobs/new');
  assert.equal(r.status, 400); assert.match(r.text, /graded work/i);
  r = await alice.post('/jobs', { title: 'Portfolio website', category: 'Web Development', description: 'Need a simple portfolio website in HTML and CSS.', budget: 1000 }, '/jobs/new');
  assert.equal(r.status, 400); assert.match(r.text, /confirm/i);

  r = await alice.post('/jobs', { title: 'Portfolio website', category: 'Web Development', description: 'Need a simple portfolio website in HTML and CSS.', budget: 1000, integrity: 'on', kind: 'startup_work' }, '/jobs/new');
  assert.equal(r.status, 302);
  const jobId = +r.location.split('/').pop();

  // Bob cannot apply without a badge
  r = await bob.post(`/jobs/${jobId}/proposals`, { price: 900, message: 'I can build this in two days.' }, `/jobs/${jobId}`);
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposals').get().n, 0);

  // Bob requests a badge, admin approves
  r = await bob.post('/badges', { domain: 'Web Development', portfolio_url: 'https://github.com/bob', note: 'React dev' }, '/profile');
  assert.equal(r.status, 302);
  const badgeId = db.prepare('SELECT id FROM badges').get().id;
  r = await bob.post(`/admin/badges/${badgeId}`, { decision: 'approve' }, '/profile');
  assert.equal(r.status, 403, 'a normal user must not reach admin routes');
  await admin.post(`/admin/badges/${badgeId}`, { decision: 'approve' }, '/admin');
  assert.equal(db.prepare('SELECT status FROM badges').get().status, 'approved');

  // Bob applies; Alice cannot apply to her own job
  r = await bob.post(`/jobs/${jobId}/proposals`, { price: 900, message: 'I can build this in two days.' }, `/jobs/${jobId}`);
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposals').get().n, 1);
  assert.throws(() => svc.createProposal(db.prepare('SELECT id FROM users WHERE email=?').get('alice@test.edu').id, jobId, { price: 900, message: 'self-apply attempt' }), /own job/);

  // Only the owner can hire
  const propId = db.prepare('SELECT id FROM proposals').get().id;
  await bob.post(`/proposals/${propId}/accept`, {}, `/jobs/${jobId}`);
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId).status, 'open');
  await alice.post(`/proposals/${propId}/accept`, {}, '/dashboard');
  let job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  assert.equal(job.status, 'in_progress'); assert.equal(job.escrow_status, 'held'); assert.equal(job.agreed_price, 900);

  // Deliver -> revision -> deliver again -> approve
  await bob.post(`/jobs/${jobId}/submit`, { submission_url: 'https://drive.google.com/x', submission_text: 'v1' }, `/jobs/${jobId}`);
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId).status, 'submitted');
  await bob.post(`/jobs/${jobId}/approve`, {}, `/jobs/${jobId}`); // helper cannot approve own work
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId).status, 'submitted');
  await alice.post(`/jobs/${jobId}/revision`, { note: 'Please make the header sticky.' }, `/jobs/${jobId}`);
  job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  assert.equal(job.status, 'in_progress'); assert.equal(job.revision_count, 1);
  await bob.post(`/jobs/${jobId}/submit`, { submission_text: 'v2 with sticky header' }, `/jobs/${jobId}`);
  await alice.post(`/jobs/${jobId}/approve`, {}, `/jobs/${jobId}`);
  job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  assert.equal(job.status, 'completed'); assert.equal(job.escrow_status, 'released');
  assert.equal(job.fee, 90); assert.equal(job.payout, 810);
  const ledger = db.prepare('SELECT type, amount FROM transactions WHERE job_id=? ORDER BY id').all(jobId);
  assert.deepEqual(ledger.map(t => `${t.type}:${t.amount}`), ['escrow_hold:900', 'payout:810', 'platform_fee:90']);

  // Reviews (one each, no duplicates)
  await alice.post(`/jobs/${jobId}/review`, { rating: 5, comment: 'Great work' }, `/jobs/${jobId}`);
  await alice.post(`/jobs/${jobId}/review`, { rating: 1, comment: 'duplicate' }, `/jobs/${jobId}`);
  await bob.post(`/jobs/${jobId}/review`, { rating: 4, comment: 'Clear client' }, `/jobs/${jobId}`);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reviews').get().n, 2);
  const bobId = db.prepare('SELECT id FROM users WHERE email=?').get('bob@test.edu').id;
  assert.deepEqual(svc.userStats(bobId), { avg: 5, reviews: 1, completed: 1, earned: 810 });

  // Pages render for each role
  for (const [c, url] of [[alice, `/jobs/${jobId}`], [bob, '/dashboard'], [admin, '/admin'], [new Client(), '/'], [new Client(), '/jobs'], [new Client(), `/u/${bobId}`]]) {
    const res = await c.req('GET', url);
    assert.equal(res.status, 200, `${url} should render`);
  }
});

test('dispute flow: admin refund returns escrow to client', async () => {
  const carol = await signup('Carol Client', 'carol@test.edu');
  const dave = await signup('Dave Helper', 'dave@test.edu');
  const admin = new Client();
  await admin.post('/login', { email: 'admin@test.edu', password: 'adminpass123' });
  const daveId = db.prepare('SELECT id FROM users WHERE email=?').get('dave@test.edu').id;
  db.prepare("INSERT INTO badges (user_id, domain, portfolio_url, status) VALUES (?, 'Graphic Design', 'https://x.test', 'approved')").run(daveId);

  let r = await carol.post('/jobs', { title: 'Poster for tech fest', category: 'Graphic Design', description: 'A3 poster for our technical fest, print ready.', budget: 800, integrity: 'on' }, '/jobs/new');
  const jobId = +r.location.split('/').pop();
  await dave.post(`/jobs/${jobId}/proposals`, { price: 800, message: 'I have done similar posters before.' }, `/jobs/${jobId}`);
  const propId = db.prepare('SELECT id FROM proposals WHERE job_id=?').get(jobId).id;
  await carol.post(`/proposals/${propId}/accept`, {}, '/dashboard');
  await carol.post(`/jobs/${jobId}/dispute`, { reason: 'Helper stopped responding for a week.' }, `/jobs/${jobId}`);
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId).status, 'disputed');
  await carol.post(`/jobs/${jobId}/approve`, {}, `/jobs/${jobId}`); // cannot approve while disputed
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId).status, 'disputed');
  await carol.post(`/admin/jobs/${jobId}/resolve`, { decision: 'release' }, '/dashboard'); // non-admin blocked
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId).status, 'disputed');
  await admin.post(`/admin/jobs/${jobId}/resolve`, { decision: 'refund' }, '/admin');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  assert.equal(job.status, 'cancelled'); assert.equal(job.escrow_status, 'refunded');
  assert.ok(db.prepare("SELECT 1 FROM transactions WHERE job_id=? AND type='refund' AND amount=800").get(jobId));
});

test('wrong password and unknown routes are handled', async () => {
  const c = new Client();
  const r = await c.post('/login', { email: 'alice@test.edu', password: 'nope-nope' });
  assert.equal(r.status, 401);
  assert.equal((await c.req('GET', '/nothing-here')).status, 404);
  assert.equal((await c.req('GET', '/jobs/9999')).status, 404);
  assert.equal((await c.req('GET', '/dashboard')).status, 302); // login required
});
