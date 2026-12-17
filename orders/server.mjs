import { verify, WebhookVerificationError } from '@portone/server-sdk/webhook';
import catalog from './catalog.mjs';
import { channel, shippingFor } from '../checkout-config.js';

const products = new Map(catalog.products.map((p) => [p.id, p]));
const validId = /^gr-[a-f0-9]{32}$/;
const reply = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
class InvalidOrder extends Error {}
function check(value) {
  if (!value) throw new InvalidOrder();
}

export function quote(items) {
  check(Array.isArray(items) && items.length && items.length <= 100);
  const counts = new Map();
  let subtotal = 0;
  const lines = items.map((item) => {
    const { id, color, size, quantity } = item ?? {};
    const p = products.get(id);
    check(p && p.colors.includes(color) && p.sizes.some((s) => s.label === size));
    check(Number.isSafeInteger(quantity) && quantity > 0 && quantity <= 99);
    counts.set(id, (counts.get(id) || 0) + quantity);
    check(counts.get(id) <= p.stock && Number.isSafeInteger(p.price) && p.price > 0);
    subtotal += p.price * quantity;
    return { id, name: p.name, color, size, quantity, price: p.price };
  });
  const shippingFee = shippingFor(subtotal);
  return { lines, subtotal, shippingFee, total: subtotal + shippingFee };
}

function field(value, max, optional = false) {
  check(typeof value === 'string' && value.length <= max && (optional || value.trim()));
  return value.trim();
}
function phone(value) {
  // Browser autofill may supply the +82 international form; normalize to domestic.
  const digits = field(value, 20)
    .replace(/[- ().]/g, '')
    .replace(/^\+?82(0?)(?=1[016789])/, '0');
  check(/^01[016789]\d{7,8}$/.test(digits));
  return digits;
}

async function create(db, data) {
  check(data?.terms === true && data.privacy === true);
  const { lines, subtotal, shippingFee, total } = quote(data.items);
  const customer = {
    fullName: field(data.name, 50),
    phoneNumber: phone(data.phone),
    email: field(data.email, 254),
  };
  check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email));
  const destination = {
    recipient: field(data.recipient, 50),
    phone: phone(data.recipientPhone),
    zip: field(data.zip, 5),
    address: field(data.address, 200),
    detail: field(data.detail ?? '', 150, true),
    memo: field(data.memo ?? '', 200, true),
  };
  check(/^\d{5}$/.test(destination.zip));
  const paymentId = 'gr-' + crypto.randomUUID().replaceAll('-', '');
  await db
    .prepare(
      `INSERT INTO orders
    (payment_id,items_json,customer_json,shipping_json,subtotal,shipping_fee,total)
    VALUES (?,?,?,?,?,?,?)`,
    )
    .bind(
      paymentId,
      JSON.stringify(lines),
      JSON.stringify(customer),
      JSON.stringify(destination),
      subtotal,
      shippingFee,
      total,
    )
    .run();
  const orderName = lines[0].name + (lines.length > 1 ? ' 외 ' + (lines.length - 1) + '건' : '');
  return reply({ paymentId, orderName, subtotal, shippingFee, total }, 201);
}

async function reconcile(env, config, id, eventType, lookup) {
  check(typeof id === 'string' && validId.test(id));
  const db = env.ORDERS;
  const read = () => db.prepare('SELECT status,total FROM orders WHERE payment_id=?').bind(id).first();
  const order = await read();
  if (!order) return reply({ error: 'unknown_order' }, 404);

  const response = await lookup('https://api.portone.io/payments/' + id, {
    headers: { Authorization: 'PortOne ' + env.PORTONE_API_SECRET },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) { console.error('portone lookup failed', response.status); return reply({ error: 'lookup_failed' }, 502); }
  const payment = await response.json();
  if (
    payment.id !== id ||
    payment.storeId !== config.storeId ||
    payment.amount?.total !== order.total ||
    payment.currency !== 'KRW' ||
    (payment.status === 'PAID' &&
      (payment.channel?.key !== config.channelKey || payment.method?.type !== 'PaymentMethodCard'))
  ) {
    console.error('payment mismatch', JSON.stringify({ status: payment.status, storeMatch: payment.storeId === config.storeId, amount: payment.amount?.total, orderTotal: order.total, currency: payment.currency, channelMatch: payment.channel?.key === config.channelKey, methodType: payment.method?.type }));
    return reply({ error: 'payment_mismatch' }, 409);
  }
  const next = { PAID: 'paid', FAILED: 'failed', CANCELLED: 'cancelled' }[payment.status];
  // Ask for redelivery when the lookup still predates the signed event.
  if (
    !next ||
    (eventType === 'Transaction.Cancelled' && next !== 'cancelled') ||
    (eventType === 'Transaction.Paid' && next === 'failed')
  ) {
    return reply({ paymentId: id, status: 'pending' }, eventType ? 503 : 202);
  }

  // Concurrent callbacks share one conditional write. A later successful retry
  // can supersede FAILED. Full cancellation is terminal, even for stale reads.
  await db
    .prepare(
      `UPDATE orders SET status=?, updated_at=CURRENT_TIMESTAMP
    WHERE payment_id=? AND (status='pending'
      OR (status='failed' AND ? IN ('paid','cancelled'))
      OR (status='paid' AND ?='cancelled'))`,
    )
    .bind(next, id, next, next)
    .run();
  const current = await read();
  return reply({ paymentId: id, status: current.status, total: current.total });
}


// --- Guest order lookup / cancellation (order number + phone verification) ---
const lookupAttempts = new Map();
function rateLimited(request, id) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const key = ip + '|' + id;
  const now = Date.now();
  const recent = (lookupAttempts.get(key) || []).filter((t) => now - t < 600000);
  recent.push(now);
  lookupAttempts.set(key, recent);
  if (lookupAttempts.size > 1000) {
    for (const [k, v] of lookupAttempts) if (now - v[v.length - 1] >= 600000) lookupAttempts.delete(k);
  }
  return recent.length > 20;
}
const maskName = (name) => (name ? name[0] + '*'.repeat(Math.max(1, name.length - 1)) : '');
const maskPhone = (digits) => digits.slice(0, 3) + '-****-' + digits.slice(-4);
const maskAddress = (address) => address.split(' ').slice(0, 2).join(' ') + ' ***';

async function authenticateOrder(env, data, request) {
  const id = data?.paymentId;
  if (typeof id !== 'string' || !validId.test(id)) return null;
  if (rateLimited(request, id)) return 'rate';
  let digits;
  try { digits = phone(data?.phone); } catch { return null; }
  const row = await env.ORDERS.prepare('SELECT * FROM orders WHERE payment_id=?').bind(id).first();
  if (!row) return null;
  let customer, shipping, items;
  try {
    customer = JSON.parse(row.customer_json);
    shipping = JSON.parse(row.shipping_json);
    items = JSON.parse(row.items_json);
  } catch { return null; }
  if (digits !== customer.phoneNumber && digits !== shipping.phone) return null;
  return { row, customer, shipping, items };
}

function publicOrder({ row, customer, shipping, items }) {
  return {
    paymentId: row.payment_id,
    status: row.status,
    cancellable: row.status === 'paid',
    items: items.map(({ name, color, size, quantity, price }) => ({ name, color, size, quantity, price })),
    subtotal: row.subtotal,
    shippingFee: row.shipping_fee,
    total: row.total,
    orderedAt: row.consent_at,
    updatedAt: row.updated_at,
    customer: { name: maskName(customer.fullName), phone: maskPhone(customer.phoneNumber) },
    shipping: {
      recipient: maskName(shipping.recipient),
      phone: maskPhone(shipping.phone),
      address: maskAddress(shipping.address),
    },
  };
}

const authFail = async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return reply({ error: 'not_found' }, 404);
};

async function lookupOrder(env, data, request) {
  const auth = await authenticateOrder(env, data, request);
  if (auth === 'rate') return reply({ error: 'rate_limited' }, 429);
  if (!auth) return authFail();
  return reply(publicOrder(auth));
}

async function cancelOrder(env, data, request, lookup) {
  const auth = await authenticateOrder(env, data, request);
  if (auth === 'rate') return reply({ error: 'rate_limited' }, 429);
  if (!auth) return authFail();
  const { row } = auth;
  if (row.status === 'cancelled') return reply({ ...publicOrder(auth), alreadyCancelled: true });
  if (row.status !== 'paid') return reply({ error: 'not_cancellable', status: row.status }, 409);
  const reason = field(data?.reason ?? '', 100, true) || '고객 요청';
  const response = await lookup('https://api.portone.io/payments/' + row.payment_id + '/cancel', {
    method: 'POST',
    headers: {
      Authorization: 'PortOne ' + env.PORTONE_API_SECRET,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reason, currentCancellableAmount: row.total }),
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    console.error('portone cancel failed', response.status);
    // A concurrent cancellation (console/webhook) may already have completed.
    const checkRes = await lookup('https://api.portone.io/payments/' + row.payment_id, {
      headers: { Authorization: 'PortOne ' + env.PORTONE_API_SECRET },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    const payment = checkRes?.ok ? await checkRes.json().catch(() => null) : null;
    if (payment?.status !== 'CANCELLED') return reply({ error: 'cancel_failed' }, 502);
  }
  await env.ORDERS.prepare(
    "UPDATE orders SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE payment_id=? AND status='paid'",
  ).bind(row.payment_id).run();
  const fresh = await env.ORDERS.prepare('SELECT * FROM orders WHERE payment_id=?').bind(row.payment_id).first();
  return reply(publicOrder({ ...auth, row: fresh }));
}

export async function handle(action, request, env, lookup = fetch, config = channel) {
  if (request.method !== 'POST') return reply({ error: 'method' }, 405);
  if (
    !env.ORDERS ||
    !env.PORTONE_API_SECRET ||
    !env.PORTONE_WEBHOOK_SECRET ||
    !config.storeId ||
    !config.channelKey
  )
    return reply({ error: 'unavailable' }, 503);
  const webhook = action === 'webhook';
  if (!webhook && request.headers.get('content-type')?.split(';')[0] !== 'application/json')
    return reply({ error: 'content_type' }, 415);
  try {
    if (Number(request.headers.get('content-length')) > 65536) return reply({ error: 'size' }, 413);
    const raw = await request.text();
    if (raw.length > 65536) return reply({ error: 'size' }, 413);
    let data;
    try {
      data = webhook
        ? await verify(env.PORTONE_WEBHOOK_SECRET, raw, Object.fromEntries(request.headers))
        : JSON.parse(raw);
    } catch (error) {
      if (error instanceof WebhookVerificationError) { console.error('webhook verify failed', error.reason); return reply({ error: 'signature' }, 401); }
      if (error instanceof SyntaxError) throw new InvalidOrder();
      throw error;
    }
    if (action === 'create') return await create(env.ORDERS, data);
    if (action === 'lookup') return await lookupOrder(env, data, request);
    if (action === 'cancel') return await cancelOrder(env, data, request, lookup);
    if (webhook) {
      if (
        !['Transaction.Paid', 'Transaction.Failed', 'Transaction.Cancelled'].includes(data?.type) ||
        data.data?.storeId !== config.storeId ||
        !validId.test(data.data?.paymentId)
      )
        return reply({ ignored: true });
      return await reconcile(env, config, data.data.paymentId, data.type, lookup);
    }
    return await reconcile(env, config, data?.paymentId, null, lookup);
  } catch (error) {
    if (error instanceof InvalidOrder) return reply({ error: 'invalid_order' }, 400);
    console.error('order handler error', action, error?.name, error?.message);
    return reply({ error: 'unavailable' }, 503);
  }
}
