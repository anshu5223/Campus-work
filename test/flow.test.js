const test = require('node:test');
const assert = require('node:assert/strict');
const { boot } = require('./helpers');

// No Razorpay keys: these tests cover direct payment (client pays helper directly; no fee, no money ledger).
const { db, svc, cfg, Client, signup, admin: adminLogin, userId, grantBadge, job: getJob, notes, jobWithProposals } = boot();
const DAY = 24 * 60 * 60 * 1000;
const sqlAgo = ms => new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);

test('anyone can sign up with an 8+ character password and any email, but only college emails can do helper work', async () => {
  const c = new Client();
  const short = await c.post('/signup', { name: 'Eve', email: 'eve@gmail.com', password: '1234567', terms: 'on' }, '/signup');
  assert.equal(short.status, 400);
  assert.match(short.text, /at least 8 characters/i);
  const host = await signup('Host Person', 'host@gmail.com', { password: 'abcd1234' }); // any email, 8-char password
  const sub = await signup('Sub Domain', 'sd@cs.test.edu'); // subdomains of an allowed domain are fine
  assert.ok(sub);

  // the outside email can post a job...
  const r = await host.post('/jobs', { title: 'Fix my landing page', category: 'Web Development', description: 'The hero image is broken on phones.', budget: 500, integrity: 'on' }, '/jobs/new');
  assert.equal(r.status, 302);
  // ...but cannot apply for one or ask for a badge
  const jobId = +r.location.split('/').pop();
  const apply = await host.post(`/jobs/${jobId}/proposals`, { price: 400, message: 'I can do it quickly.' }, `/jobs/${jobId}`);
  assert.equal(apply.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposals WHERE job_id=?').get(jobId).n, 0);
  await host.post('/badges', { domain: 'Web Development', portfolio_url: 'https://github.com/x' }, '/profile');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM badges WHERE user_id=?').get(userId('host@gmail.com')).n, 0);
  assert.throws(() => svc.requestBadge(userId('host@gmail.com'), { domain: 'Web Development', portfolio_url: 'https://github.com/x' }), /college email/);
});

test('POST without a CSRF token is rejected', async () => {
  const c = new Client();
  const res = await c.req('POST', '/login', { email: 'a@test.edu', password: 'x' });
  assert.equal(res.status, 403);
});

test('full flow: badge -> job -> hire -> revision -> approve -> review', async () => {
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
  // Direct payment: no platform fee, the helper is owed the full price, and no money ledger is written
  assert.equal(job.fee, 0); assert.equal(job.payout, 900);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions WHERE job_id=?').get(jobId).n, 0);
  assert.ok(notes('alice@test.edu').some(n => n.type === 'pay_helper' && /pay the helper ₹900 directly/.test(n.body)));
  assert.ok(notes('bob@test.edu').some(n => n.type === 'released' && /pay you ₹900 directly/.test(n.body)));

  // Reviews (one each, no duplicates)
  await alice.post(`/jobs/${jobId}/review`, { rating: 5, comment: 'Great work' }, `/jobs/${jobId}`);
  await alice.post(`/jobs/${jobId}/review`, { rating: 1, comment: 'duplicate' }, `/jobs/${jobId}`);
  await bob.post(`/jobs/${jobId}/review`, { rating: 4, comment: 'Clear client' }, `/jobs/${jobId}`);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reviews').get().n, 2);
  const bobId = db.prepare('SELECT id FROM users WHERE email=?').get('bob@test.edu').id;
  assert.deepEqual(svc.userStats(bobId), { avg: 5, reviews: 1, completed: 1, earned: 900 });

  // Pages render for each role
  for (const [c, url] of [[alice, `/jobs/${jobId}`], [bob, '/dashboard'], [bob, '/notifications'], [admin, '/admin'], [new Client(), '/'], [new Client(), '/jobs'], [new Client(), `/u/${bobId}`]]) {
    const res = await c.req('GET', url);
    assert.equal(res.status, 200, `${url} should render`);
  }
});

test('dispute flow: admin sides with the client, nothing is owed', async () => {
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
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions WHERE job_id=?').get(jobId).n, 0);
  assert.ok(notes('carol@test.edu').some(n => /don't owe the helper anything/.test(n.body)));
});

test('wrong password and unknown routes are handled', async () => {
  const c = new Client();
  const r = await c.post('/login', { email: 'alice@test.edu', password: 'nope-nope' });
  assert.equal(r.status, 401);
  assert.equal((await c.req('GET', '/nothing-here')).status, 404);
  assert.equal((await c.req('GET', '/jobs/9999')).status, 404);
  assert.equal((await c.req('GET', '/dashboard')).status, 302); // login required
});

test('direct payment is used when no Razorpay keys are set, and the site says so', async () => {
  assert.equal(require('../payments').isEnabled(), false);
  const home = await new Client().get('/');
  assert.match(home.text, /pay helpers directly/);
  assert.doesNotMatch(home.text, /simulated|MVP|escrow-protected/i);
});

test('health check and persistent sessions', async () => {
  const h = await new Client().get('/healthz');
  assert.equal(h.status, 200);
  const c = await signup('Sess Ion', 'session-test@test.edu');
  assert.ok(db.prepare('SELECT COUNT(*) n FROM sessions').get().n >= 1, 'sessions are stored in the database');
  assert.equal((await c.req('GET', '/dashboard')).status, 200);
  await c.post('/logout', {}, '/');
  assert.equal((await c.req('GET', '/dashboard')).status, 302, 'logout ends the session');
});

test('auto-approve: work is approved 3 days after delivery if the client does not respond', async () => {
  const client = await signup('Ira Client', 'ira@test.edu');
  const helper = await signup('Jai Helper', 'jai@test.edu');
  grantBadge('jai@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [helper], { price: 1000 });
  await client.post(`/proposals/${proposalIds[0]}/accept`, {}, '/dashboard');
  await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'Final poster attached' }, `/jobs/${jobId}`);
  const j = getJob(jobId);
  assert.equal(j.status, 'submitted');
  assert.ok(j.submitted_at, 'delivery time is recorded');

  // The job page tells both sides when the auto-release happens
  assert.match((await client.get(`/jobs/${jobId}`)).text, /approved automatically and you owe the helper/);
  assert.match((await helper.get(`/jobs/${jobId}`)).text, /your work is approved automatically/);

  // 2 days later: nothing happens yet
  db.prepare('UPDATE jobs SET submitted_at=? WHERE id=?').run(sqlAgo(2 * DAY), jobId);
  assert.equal(svc.autoReleaseDue(), 0);
  assert.equal(getJob(jobId).status, 'submitted');

  // Just past 3 days: approved exactly once; the helper is owed the full price
  db.prepare('UPDATE jobs SET submitted_at=? WHERE id=?').run(sqlAgo(3 * DAY + 60 * 1000), jobId);
  assert.equal(svc.autoReleaseDue(), 1);
  assert.equal(svc.autoReleaseDue(), 0);
  const done = getJob(jobId);
  assert.equal(done.status, 'completed'); assert.equal(done.escrow_status, 'released'); assert.equal(done.auto_released, 1);
  assert.equal(done.fee, 0); assert.equal(done.payout, 1000);
  assert.ok(notes('jai@test.edu').some(n => n.type === 'released' && /did not respond/.test(n.body)));
  assert.ok(notes('ira@test.edu').some(n => n.type === 'released' && /auto-approved/.test(n.body)));
  assert.match((await client.get(`/jobs/${jobId}`)).text, /auto-approved/);
});

test('auto-release: a revision restarts the clock, and a late revision request is too late', async () => {
  const client = await signup('Kia Client', 'kia@test.edu');
  const helper = await signup('Lou Helper', 'lou@test.edu');
  grantBadge('lou@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [helper]);
  await client.post(`/proposals/${proposalIds[0]}/accept`, {}, '/dashboard');
  await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'v1' }, `/jobs/${jobId}`);
  db.prepare('UPDATE jobs SET submitted_at=? WHERE id=?').run(sqlAgo(2 * DAY), jobId);
  await client.post(`/jobs/${jobId}/revision`, { note: 'Bigger title please' }, `/jobs/${jobId}`);
  assert.equal(getJob(jobId).status, 'in_progress');
  assert.equal(svc.autoReleaseDue(), 0, 'in-progress work is never auto-released');

  await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'v2' }, `/jobs/${jobId}`);
  assert.equal(svc.autoReleaseDue(), 0, 'the new delivery has a fresh 3-day window');

  // Deadline passes before the scheduler runs: the client's late revision request does not reopen the job.
  db.prepare('UPDATE jobs SET submitted_at=? WHERE id=?').run(sqlAgo(4 * DAY), jobId);
  await client.post(`/jobs/${jobId}/revision`, { note: 'One more change' }, `/jobs/${jobId}`);
  const j = getJob(jobId);
  assert.equal(j.status, 'completed'); assert.equal(j.auto_released, 1); assert.equal(j.revision_count, 1);
});

test('disputed jobs are never auto-released', async () => {
  const client = await signup('Mo Client', 'mo@test.edu');
  const helper = await signup('Nia Helper', 'nia@test.edu');
  grantBadge('nia@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [helper]);
  await client.post(`/proposals/${proposalIds[0]}/accept`, {}, '/dashboard');
  await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'done' }, `/jobs/${jobId}`);
  await client.post(`/jobs/${jobId}/dispute`, { reason: 'The delivery is missing half the work.' }, `/jobs/${jobId}`);
  db.prepare('UPDATE jobs SET submitted_at=? WHERE id=?').run(sqlAgo(10 * DAY), jobId);
  assert.equal(svc.autoReleaseDue(), 0);
  assert.equal(getJob(jobId).status, 'disputed');
  assert.ok(notes('nia@test.edu').some(n => n.type === 'dispute'));
  assert.ok(notes('admin@test.edu').some(n => n.type === 'dispute' && n.body.includes(`#${jobId}`)));
});

test('notifications: each step notifies the other side; open and mark-all-read work', async () => {
  const client = await signup('Oz Client', 'oz@test.edu');
  const helper = await signup('Pia Helper', 'pia@test.edu');
  const other = await signup('Quin Helper', 'quin@test.edu');
  grantBadge('pia@test.edu', 'Graphic Design'); grantBadge('quin@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [helper, other]);
  assert.equal(notes('oz@test.edu').filter(n => n.type === 'proposal').length, 2);

  await client.post(`/proposals/${proposalIds[0]}/accept`, {}, '/dashboard');
  assert.ok(notes('pia@test.edu').some(n => n.type === 'hired'));
  assert.ok(notes('quin@test.edu').some(n => n.type === 'proposal_closed'));

  // Two chat messages produce a single unread notification
  await helper.post(`/jobs/${jobId}/messages`, { body: 'Starting now' }, `/jobs/${jobId}`);
  await helper.post(`/jobs/${jobId}/messages`, { body: 'Draft by tonight' }, `/jobs/${jobId}`);
  assert.equal(notes('oz@test.edu').filter(n => n.type === 'message').length, 1);

  await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'done' }, `/jobs/${jobId}`);
  assert.ok(notes('oz@test.edu').some(n => n.type === 'delivered' && /3 days/.test(n.body)));
  await client.post(`/jobs/${jobId}/approve`, {}, `/jobs/${jobId}`);
  assert.ok(notes('pia@test.edu').some(n => n.type === 'released' && /₹800/.test(n.body)));
  await client.post(`/jobs/${jobId}/review`, { rating: 5 }, `/jobs/${jobId}`);
  assert.ok(notes('pia@test.edu').some(n => n.type === 'review'));

  // Header badge shows the unread count; the list page renders them
  const unread = svc.unreadCount(userId('oz@test.edu'));
  assert.ok(unread >= 4);
  assert.match((await client.get('/dashboard')).text, new RegExp(`class="count">${unread}<`));
  const list = await client.get('/notifications');
  assert.equal(list.status, 200); assert.match(list.text, /sent a proposal/);

  // Opening a notification marks it read and redirects to its link; others' notifications are off-limits
  const first = notes('oz@test.edu')[0];
  const opened = await client.req('GET', `/notifications/${first.id}`);
  assert.equal(opened.status, 302); assert.equal(opened.headers.get('location'), `/jobs/${jobId}`);
  assert.ok(db.prepare('SELECT read_at FROM notifications WHERE id=?').get(first.id).read_at);
  const piaNote = notes('pia@test.edu')[0];
  await client.req('GET', `/notifications/${piaNote.id}`);
  assert.equal(db.prepare('SELECT read_at FROM notifications WHERE id=?').get(piaNote.id).read_at, null);

  await client.post('/notifications/read-all', {}, '/notifications');
  assert.equal(svc.unreadCount(userId('oz@test.edu')), 0);
  assert.doesNotMatch((await client.get('/dashboard')).text, /class="count"/);
});

test('badge decisions notify the requester', async () => {
  const u = await signup('Rae Designer', 'rae@test.edu');
  const admin = await adminLogin();
  await u.post('/badges', { domain: 'Video Editing', portfolio_url: 'https://youtube.com/rae' }, '/profile');
  const b = db.prepare('SELECT id FROM badges WHERE user_id=?').get(userId('rae@test.edu'));
  await admin.post(`/admin/badges/${b.id}`, { decision: 'approve' }, '/admin');
  assert.ok(notes('rae@test.edu').some(n => n.type === 'badge' && /approved/.test(n.body)));
});

test('referral codes: share link, sign up with a code, referrer is credited and notified', async () => {
  const referrer = await signup('Sam Referrer', 'sam@test.edu');
  const samId = userId('sam@test.edu');
  const code = db.prepare('SELECT referral_code FROM users WHERE id=?').get(samId).referral_code;
  assert.match(code, /^SAMR[A-Z2-9]{4}$/);

  const dash = await referrer.get('/dashboard');
  assert.match(dash.text, new RegExp(code));
  assert.match(dash.text, new RegExp(`/signup\\?ref=${code}`));
  assert.match((await new Client().get(`/signup?ref=${code}`)).text, new RegExp(`name="ref" value="${code}"`));

  // Unknown code is refused (so typos are caught); empty code is fine
  const bad = await new Client().post('/signup', { name: 'Tia', email: 'tia@test.edu', password: 'password123', terms: 'on', ref: 'NOPE1234' }, '/signup');
  assert.equal(bad.status, 400); assert.match(bad.text, /referral code does not exist/);
  assert.equal(db.prepare('SELECT 1 FROM users WHERE email=?').get('tia@test.edu'), undefined);
  await signup('Uma NoRef', 'uma@test.edu', { ref: '' });
  assert.equal(db.prepare('SELECT referred_by FROM users WHERE email=?').get('uma@test.edu').referred_by, null);

  // Codes are case-insensitive
  const friend = await signup('Tia Friend', 'tia@test.edu', { ref: code.toLowerCase() });
  assert.equal(db.prepare('SELECT referred_by FROM users WHERE email=?').get('tia@test.edu').referred_by, samId);
  assert.ok(notes('sam@test.edu').some(n => n.type === 'referral' && /Tia Friend joined/.test(n.body)));
  let stats = svc.referralStats(samId);
  assert.equal(stats.signups, 1); assert.equal(stats.active, 0);

  // When the referred user completes a first job, the referrer hears about it (once)
  const helper = await signup('Vik Helper', 'vik@test.edu');
  grantBadge('vik@test.edu', 'Graphic Design');
  for (let i = 0; i < 2; i++) {
    const { jobId, proposalIds } = await jobWithProposals(friend, [helper], { title: `Poster number ${i + 1}` });
    await friend.post(`/proposals/${proposalIds[0]}/accept`, {}, '/dashboard');
    await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'done' }, `/jobs/${jobId}`);
    await friend.post(`/jobs/${jobId}/approve`, {}, `/jobs/${jobId}`);
  }
  assert.equal(notes('sam@test.edu').filter(n => /completed their first job/.test(n.body)).length, 1);
  stats = svc.referralStats(samId);
  assert.equal(stats.active, 1);
  assert.match((await referrer.get('/dashboard')).text, /Tia Friend<\/a> ✓/);

  // Users created outside signup (seed / admin bootstrap) get a code lazily
  assert.match(svc.referralCodeFor(userId('admin@test.edu')), /^ADMI[A-Z2-9]{4}$/);
});
