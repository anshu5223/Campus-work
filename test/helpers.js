// Shared test setup: boots the app on a temp database and gives a cookie-keeping HTTP client.
// Not a test file itself (npm test only runs test/*.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function boot(extraEnv = {}) {
  const dbFile = path.join(os.tmpdir(), `campuswork-test-${process.pid}.db`);
  // Configure BEFORE loading the app. A developer's .env must not leak into tests.
  Object.assign(process.env, {
    CAMPUSWORK_SKIP_DOTENV: '1',
    DB_FILE: dbFile,
    ALLOWED_DOMAINS: 'test.edu',
    ADMIN_EMAIL: 'admin@test.edu',
    ADMIN_PASSWORD: 'adminpass123',
    FEE_PERCENT: '10',
    SKILLCHECK_ENABLED: '0', // tests must never reach GitHub; skillcheck tests call runCheck directly
    AUTO_RELEASE_DAYS: '3',
    RAZORPAY_KEY_ID: '',
    RAZORPAY_KEY_SECRET: '',
    RAZORPAY_WEBHOOK_SECRET: '',
  }, extraEnv);

  const ctx = {
    app: require('../server'),
    db: require('../db'),
    svc: require('../services'),
    cfg: require('../config'),
    base: '',
  };
  let server;
  test.before(async () => {
    await new Promise(r => { server = ctx.app.listen(0, r); });
    ctx.base = `http://127.0.0.1:${server.address().port}`;
  });
  test.after(() => {
    server.close();
    ctx.db.close();
    for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) fs.rmSync(f, { force: true });
  });

  class Client {
    constructor() { this.cookie = ''; }
    async req(method, url, form) {
      const headers = { cookie: this.cookie };
      let body;
      if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
      const res = await fetch(ctx.base + url, { method, headers, body, redirect: 'manual' });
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
    async get(url) { const res = await this.req('GET', url); return { status: res.status, text: await res.text() }; }
    async follow(r) { return (await (await this.req('GET', r.location)).text()); }
  }
  ctx.Client = Client;

  ctx.signup = async (name, email, extra = {}) => {
    const c = new Client();
    const r = await c.post('/signup', { name, email, password: 'password123', terms: 'on', ...extra }, '/signup');
    assert.equal(r.status, 302, `signup failed for ${email}: ${r.text.slice(0, 300)}`);
    return c;
  };
  ctx.admin = async () => {
    const c = new Client();
    assert.equal((await c.post('/login', { email: 'admin@test.edu', password: 'adminpass123' })).status, 302);
    return c;
  };
  ctx.userId = email => ctx.db.prepare('SELECT id FROM users WHERE email=?').get(email).id;
  ctx.grantBadge = (email, domain) => ctx.db.prepare(
    "INSERT OR IGNORE INTO badges (user_id, domain, portfolio_url, status) VALUES (?, ?, 'https://x.test', 'approved')"
  ).run(ctx.userId(email), domain);
  ctx.job = id => ctx.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  ctx.notes = email => ctx.db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id').all(ctx.userId(email));

  // Client posts a job and the helper(s) apply. Returns { jobId, proposalIds }.
  ctx.jobWithProposals = async (client, helpers, { title = 'Poster for tech fest', category = 'Graphic Design', price = 800 } = {}) => {
    const r = await client.post('/jobs', { title, category, description: 'A3 poster for our technical fest, print ready.', budget: price, integrity: 'on' }, '/jobs/new');
    assert.equal(r.status, 302);
    const jobId = +r.location.split('/').pop();
    for (const h of helpers) {
      await h.post(`/jobs/${jobId}/proposals`, { price, message: 'I have done similar work before.' }, `/jobs/${jobId}`);
    }
    const proposalIds = ctx.db.prepare('SELECT id FROM proposals WHERE job_id=? ORDER BY id').all(jobId).map(p => p.id);
    assert.equal(proposalIds.length, helpers.length, 'every helper should have applied');
    return { jobId, proposalIds };
  };
  return ctx;
}

module.exports = { boot };
