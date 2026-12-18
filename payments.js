// Thin Razorpay client (Orders API + signature checks). No SDK needed: fetch + crypto are built into Node.
// When RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set, isEnabled() is false and the app falls back
// to direct payment in services.js (the client pays the helper themselves after approval).
// Docs: https://razorpay.com/docs/payments/server-integration/nodejs/
const crypto = require('crypto');
const cfg = require('./config');

// Read cfg on every call (not at load time) so tests can switch modes.
const isEnabled = () => !!(cfg.RAZORPAY_KEY_ID && cfg.RAZORPAY_KEY_SECRET);
const isTestMode = () => cfg.RAZORPAY_KEY_ID.startsWith('rzp_test_');
const webhookEnabled = () => isEnabled() && !!cfg.RAZORPAY_WEBHOOK_SECRET;

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Checkout success handler returns these three values; the signature is
// HMAC-SHA256(order_id + "|" + payment_id) keyed with the key secret.
function verifyPaymentSignature({ orderId, paymentId, signature }) {
  if (!isEnabled() || !orderId || !paymentId || !signature) return false;
  return safeEqual(hmac(cfg.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), signature);
}

// Webhooks: X-Razorpay-Signature = HMAC-SHA256(raw request body) keyed with the webhook secret
// (set in Dashboard → Settings → Webhooks; it is NOT the API key secret).
function verifyWebhookSignature(rawBody, signature) {
  if (!webhookEnabled() || !signature) return false;
  return safeEqual(hmac(cfg.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);
}

// amount is in paise. Returns the order object ({ id: 'order_…', amount, currency, status, … }).
async function createOrder({ amountPaise, receipt, notes }) {
  if (!isEnabled()) throw new Error('Razorpay is not configured.');
  const auth = Buffer.from(`${cfg.RAZORPAY_KEY_ID}:${cfg.RAZORPAY_KEY_SECRET}`).toString('base64');
  const res = await fetch(`${cfg.RAZORPAY_API_BASE}/v1/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id) {
    throw new Error(`Razorpay order failed (HTTP ${res.status}): ${body.error?.description || 'no details'}`);
  }
  return body;
}

module.exports = { isEnabled, isTestMode, webhookEnabled, verifyPaymentSignature, verifyWebhookSignature, createOrder, hmac };
