// Razorpay mode: a local mock stands in for api.razorpay.com; signatures are computed exactly as Razorpay does.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { boot } = require('./helpers');

const KEY_ID = 'rzp_test_campuswork';
const KEY_SECRET = 'test_key_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';
const ctx = boot({ RAZORPAY_KEY_ID: KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET });
const { db, svc, cfg, Client, signup, admin: adminLogin, userId, grantBadge, job: getJob, notes, jobWithProposals } = ctx;

// ---- mock Razorpay Orders API ----
const orders = []; // requests received
let failNext = false;
let mock;
test.before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const expectedAuth = 'Basic ' + Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64');
      if (req.method !== 'POST' || req.url !== '/v1/orders') return send(404, { error: { description: 'not found' } });
      if (req.headers.authorization !== expectedAuth) return send(401, { error: { description: 'Authentication failed' } });
      if (failNext) { failNext = false; return send(500, { error: { description: 'Gateway down' } }); }
      const data = JSON.parse(body);
      orders.push(data);
      send(200, { id: `order_T${orders.length}${crypto.randomBytes(4).toString('hex')}`, entity: 'order', status: 'created', ...data });
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  cfg.RAZORPAY_API_BASE = `http://127.0.0.1:${mock.address().port}`;
});
test.after(() => mock.close());

const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const checkoutSignature = (orderId, paymentId) => sign(KEY_SECRET, `${orderId}|${paymentId}`);
async function webhook(event, payment, { secret = WEBHOOK_SECRET } = {}) {
  const body = JSON.stringify({ entity: 'event', event, payload: { payment: { entity: { entity: 'payment', status: 'captured', ...payment } } } });
  const res = await fetch(`${ctx.base}/webhooks/razorpay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(secret, body) },
    body,
  });
  return { status: res.status, json: await res.json() };
}

const payments = jobId => db.prepare('SELECT * FROM payments WHERE job_id=? ORDER BY id').all(jobId);
const ledger = jobId => db.prepare('SELECT type, amount FROM transactions WHERE job_id=? ORDER BY id').all(jobId).map(t => `${t.type}:${t.amount}`);

test('hiring goes through Razorpay checkout; the payment signature is verified', async () => {
  const client = await signup('Ana Client', 'ana@test.edu');
  const helper = await signup('Ben Helper', 'ben@test.edu');
  const stranger = await signup('Cy Stranger', 'cy@test.edu');
  grantBadge('ben@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [helper], { price: 900 });

  // The simulated path is closed when keys are configured
  assert.throws(() => svc.acceptProposal(userId('ana@test.edu'), proposalIds[0]), /Online payment is required/);
  assert.match((await client.get(`/jobs/${jobId}`)).text, /Hire &amp; pay/);

  // Hire -> order created at Razorpay (amount in paise) -> redirect to checkout
  let r = await client.post(`/proposals/${proposalIds[0]}/accept`, {}, `/jobs/${jobId}`);
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/payments\/\d+\/checkout$/);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].amount, 90000); assert.equal(orders[0].currency, 'INR');
  assert.deepEqual(orders[0].notes, { job_id: String(jobId), proposal_id: String(proposalIds[0]) });
  assert.ok(orders[0].receipt.length <= 40);
  let [pay] = payments(jobId);
  assert.equal(pay.status, 'created'); assert.equal(pay.amount, 900);
  assert.equal(getJob(jobId).status, 'open', 'not hired until paid');

  const page = await client.get(r.location);
  assert.equal(page.status, 200);
  assert.match(page.text, /checkout\.razorpay\.com\/v1\/checkout\.js/);
  assert.match(page.text, new RegExp(`data-order="${pay.order_id}"`));
  assert.match(page.text, new RegExp(`data-key="${KEY_ID}"`));
  assert.match(page.text, /data-amount="90000"/);
  assert.equal((await stranger.get(r.location)).status, 404, 'only the payer can open the checkout');

  // Clicking hire again reuses the open order instead of creating a new one
  r = await client.post(`/proposals/${proposalIds[0]}/accept`, {}, `/jobs/${jobId}`);
  assert.equal(r.location, `/payments/${pay.id}/checkout`);
  assert.equal(orders.length, 1);

  // Forged signature: rejected, nothing changes
  await client.post('/payments/verify', { razorpay_order_id: pay.order_id, razorpay_payment_id: 'pay_FAKE', razorpay_signature: 'f'.repeat(64) }, '/dashboard');
  assert.equal(getJob(jobId).status, 'open');
  assert.equal(payments(jobId)[0].status, 'created');

  // Valid signature but someone else's order: rejected
  const paymentId = 'pay_TestOK001';
  await stranger.post('/payments/verify', { razorpay_order_id: pay.order_id, razorpay_payment_id: paymentId, razorpay_signature: checkoutSignature(pay.order_id, paymentId) }, '/dashboard');
  assert.equal(getJob(jobId).status, 'open');

  // Genuine checkout callback: helper hired, money held in escrow
  r = await client.post('/payments/verify', { razorpay_order_id: pay.order_id, razorpay_payment_id: paymentId, razorpay_signature: checkoutSignature(pay.order_id, paymentId) }, '/dashboard');
  assert.equal(r.status, 302); assert.equal(r.location, `/jobs/${jobId}`);
  let job = getJob(jobId);
  assert.equal(job.status, 'in_progress'); assert.equal(job.escrow_status, 'held'); assert.equal(job.helper_id, userId('ben@test.edu'));
  [pay] = payments(jobId);
  assert.equal(pay.status, 'paid'); assert.equal(pay.payment_id, paymentId);
  assert.deepEqual(ledger(jobId), ['escrow_hold:900']);
  assert.ok(notes('ben@test.edu').some(n => n.type === 'hired'));
  assert.ok(notes('ana@test.edu').some(n => n.type === 'payment' && /held in escrow/.test(n.body)));
  assert.match((await client.get(`/jobs/${jobId}`)).text, new RegExp(`Paid via Razorpay · <code>${paymentId}</code>`));
  assert.equal((await client.req('GET', `/payments/${pay.id}/checkout`)).status, 302, 'a paid checkout redirects to the job');

  // The webhook for the same payment arrives afterwards: acknowledged, no double hold
  const wh = await webhook('payment.captured', { id: paymentId, order_id: pay.order_id, amount: 90000 });
  assert.equal(wh.status, 200);
  assert.deepEqual(ledger(jobId), ['escrow_hold:900']);

  // Rest of the flow is unchanged: deliver -> approve -> payout
  await helper.post(`/jobs/${jobId}/submit`, { submission_text: 'Poster done' }, `/jobs/${jobId}`);
  await client.post(`/jobs/${jobId}/approve`, {}, `/jobs/${jobId}`);
  job = getJob(jobId);
  assert.equal(job.status, 'completed'); assert.equal(job.payout, 810);
  assert.deepEqual(ledger(jobId), ['escrow_hold:900', 'payout:810', 'platform_fee:90']);
  assert.match((await new Client().get('/')).text, /Razorpay test mode: no real money moves/);
});

test('webhook: confirms payment on its own, rejects bad signatures, flags late payments for refund', async () => {
  const client = await signup('Dia Client', 'dia@test.edu');
  const h1 = await signup('Eli Helper', 'eli@test.edu');
  const h2 = await signup('Fay Helper', 'fay@test.edu');
  grantBadge('eli@test.edu', 'Graphic Design'); grantBadge('fay@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [h1, h2], { price: 500 });

  // The client opens checkout for both helpers (e.g. two tabs): two orders
  await client.post(`/proposals/${proposalIds[0]}/accept`, {}, `/jobs/${jobId}`);
  await client.post(`/proposals/${proposalIds[1]}/accept`, {}, `/jobs/${jobId}`);
  const [o1, o2] = payments(jobId);
  assert.ok(o1 && o2 && o1.order_id !== o2.order_id);

  // Bad signature / wrong secret
  let wh = await webhook('payment.captured', { id: 'pay_X1', order_id: o1.order_id, amount: 50000 }, { secret: 'wrong' });
  assert.equal(wh.status, 400);
  assert.equal(getJob(jobId).status, 'open');

  // Amount mismatch: acknowledged but ignored
  wh = await webhook('payment.captured', { id: 'pay_X1', order_id: o1.order_id, amount: 100 });
  assert.equal(wh.status, 200); assert.match(wh.json.ignored, /amount/);
  assert.equal(getJob(jobId).status, 'open');

  // A failed attempt is recorded; the order stays payable
  wh = await webhook('payment.failed', { id: 'pay_F1', order_id: o1.order_id, amount: 50000, status: 'failed', error_description: 'Card declined' });
  assert.equal(wh.status, 200);
  assert.equal(payments(jobId)[0].status, 'created'); assert.match(payments(jobId)[0].note, /Card declined/);

  // order.paid alone (browser closed before the callback) hires the helper
  wh = await webhook('order.paid', { id: 'pay_X1', order_id: o1.order_id, amount: 50000 });
  assert.equal(wh.status, 200);
  assert.equal(getJob(jobId).status, 'in_progress'); assert.equal(getJob(jobId).helper_id, userId('eli@test.edu'));

  // The second order gets paid too: job is taken, so the payment is flagged for refund, not double-hired
  wh = await webhook('payment.captured', { id: 'pay_X2', order_id: o2.order_id, amount: 50000 });
  assert.equal(wh.status, 200);
  assert.equal(getJob(jobId).helper_id, userId('eli@test.edu'));
  assert.equal(payments(jobId)[1].status, 'refund_due');
  assert.deepEqual(ledger(jobId), ['escrow_hold:500']);
  assert.ok(notes('dia@test.edu').some(n => /will be refunded/.test(n.body)));

  // Admin sees it and marks it refunded after refunding in the Razorpay Dashboard
  const admin = await adminLogin();
  const page = await admin.get('/admin');
  assert.match(page.text, /Razorpay refunds to process \(1\)/); assert.match(page.text, /pay_X2/);
  await admin.post(`/admin/payments/${o2.id}/refunded`, {}, '/admin');
  assert.equal(payments(jobId)[1].status, 'refunded');
  await client.post(`/admin/payments/${o2.id}/refunded`, {}, '/dashboard'); // non-admin blocked (403), no change
  assert.equal(payments(jobId)[1].status, 'refunded');

  // Unknown order (e.g. another app on the same Razorpay account): acknowledged, ignored
  wh = await webhook('payment.captured', { id: 'pay_Z', order_id: 'order_NotOurs', amount: 100 });
  assert.equal(wh.status, 200); assert.ok(wh.json.ignored);

  // A dispute decided for the client flags the real payment for refund
  await client.post(`/jobs/${jobId}/dispute`, { reason: 'Helper has not started after a week.' }, `/jobs/${jobId}`);
  await admin.post(`/admin/jobs/${jobId}/resolve`, { decision: 'refund' }, '/admin');
  assert.equal(getJob(jobId).escrow_status, 'refunded');
  assert.equal(payments(jobId)[0].status, 'refund_due');
});

test('gateway errors surface as a friendly message and create nothing', async () => {
  const client = await signup('Gus Client', 'gus@test.edu');
  const helper = await signup('Hal Helper', 'hal@test.edu');
  grantBadge('hal@test.edu', 'Graphic Design');
  const { jobId, proposalIds } = await jobWithProposals(client, [helper]);
  failNext = true;
  const r = await client.post(`/proposals/${proposalIds[0]}/accept`, {}, `/jobs/${jobId}`);
  assert.equal(r.status, 302);
  assert.match(await client.follow(r), /Could not start the payment/);
  assert.equal(payments(jobId).length, 0);
  assert.equal(getJob(jobId).status, 'open');
});
