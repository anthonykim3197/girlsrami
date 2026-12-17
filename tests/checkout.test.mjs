import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, quote } from '../orders/server.mjs';
import { shippingFor } from '../checkout-config.js';
import catalog from '../seo-products.json' with { type: 'json' };

const p = catalog.products[0];
const line = { id: p.id, color: p.colors[0], size: p.sizes[0].label, quantity: 2, price: 1 };
const data = {
  name: '테스트',
  recipient: '테스트',
  phone: '010-0000-0000',
  recipientPhone: '01000000000',
  email: 'mock@example.invalid',
  zip: '00000',
  address: '테스트',
  privacy: true,
  terms: true,
  items: [line],
  total: 1,
};

test('catalog prices override submitted prices, including the free shipping boundary', () => {
  assert.deepEqual([49999, 50000, 50001].map(shippingFor), [3000, 0, 0]);
  assert.equal(quote([line]).total, p.price * 2 + 3000);
  assert.equal(quote([{ ...line, quantity: 4 }]).total, p.price * 4);
  for (const bad of [
    { id: 'unknown' },
    { size: 'unknown' },
    { color: 'unknown' },
    { quantity: 0 },
    { quantity: -1 },
    { quantity: 1.2 },
    { quantity: '1' },
    { quantity: 100 },
  ])
    assert.throws(() => quote([{ ...line, ...bad }]));
  assert.throws(() => quote(Array(30).fill({ ...line, quantity: 99 })));
  assert.throws(() => quote([]));
});

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../orders/migrations/0001_orders.sql', import.meta.url), 'utf8'));
  const ORDERS = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind: (...params) => ({
          run: () => stmt.run(...params),
          first: () => stmt.get(...params),
        }),
      };
    },
  };
  const key = randomBytes(32);
  const config = { storeId: 'mock-store', channelKey: 'mock-channel' };
  const env = {
    ORDERS,
    PORTONE_WEBHOOK_SECRET: 'whsec_' + key.toString('base64'),
    PORTONE_API_SECRET: randomBytes(16).toString('hex'),
  };
  const payment = {
    status: 'PAID',
    storeId: config.storeId,
    currency: 'KRW',
    channel: { key: config.channelKey },
    method: { type: 'PaymentMethodCard' },
  };
  const calls = [];
  const lookup = async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    if (url.endsWith('/cancel')) {
      payment.status = 'CANCELLED';
      return Response.json({ cancellation: { status: 'SUCCEEDED' } });
    }
    return Response.json(payment);
  };
  function send(action, body, headers = {}, bindings = env) {
    const request = new Request('https://example.invalid/', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', ...headers },
    });
    return handle(action, request, bindings, lookup, config);
  }
  async function create() {
    const response = await send('create', JSON.stringify(data));
    assert.equal(response.status, 201);
    const order = await response.json();
    assert.equal(order.total, quote(data.items).total);
    payment.id = order.paymentId;
    payment.amount = { total: order.total };
  }
  function webhook(type = 'Transaction.Paid', offset = 0, suffix = '') {
    const body = JSON.stringify({ type, data: { paymentId: payment.id, storeId: config.storeId } });
    const ts = Math.floor(Date.now() / 1000) + offset;
    const signature = createHmac('sha256', key)
      .update('event.' + ts + '.' + body)
      .digest('base64');
    return send('webhook', body + suffix, {
      'webhook-id': 'event',
      'webhook-timestamp': String(ts),
      'webhook-signature': 'v1,' + signature,
    });
  }
  return {
    create,
    send,
    webhook,
    calls,
    payment,
    env,
    complete: () => send('complete', JSON.stringify({ paymentId: payment.id, status: 'PAID' })),
    status: () => db.prepare('SELECT status FROM orders').get().status,
    writes: () => db.prepare('SELECT total_changes() AS n').get().n,
  };
}

test('preview has no binding, invalid address or missing consent cannot create orders', async () => {
  const f = fixture();
  assert.equal((await f.send('create', '{}', {}, {})).status, 503);
  for (const bad of [
    { privacy: false },
    { terms: false },
    { zip: '12' },
    { phone: '' },
    { email: 'bad' },
  ])
    assert.equal((await f.send('create', JSON.stringify({ ...data, ...bad }))).status, 400);
  assert.equal(f.writes(), 0);
});

test('international +82 phone numbers are normalized and accepted', async () => {
  for (const phone of ['+821000000000', '+82 10-0000-0000', '821000000000', '+82 010-0000-0000', '(010) 0000-0000']) {
    const f = fixture();
    const res = await f.send('create', JSON.stringify({ ...data, phone, recipientPhone: phone }));
    assert.equal(res.status, 201, phone);
  }
});

test('only signed fresh raw webhooks can reconcile, even if parsed JSON would match', async () => {
  const f = fixture();
  await f.create();
  assert.equal((await f.webhook(undefined, 0, ' ')).status, 401);
  assert.equal((await f.webhook(undefined, -3600)).status, 401);
  assert.equal((await f.send('webhook', '{}')).status, 401);
  assert.equal(f.calls.length, 0);
  assert.equal(f.status(), 'pending');
});

test('concurrent webhooks and browser callback write paid once, then full cancellation wins', async () => {
  const f = fixture();
  await f.create();
  for (const res of await Promise.all([f.webhook(), f.complete(), f.webhook()])) {
    const body = await res.json();
    assert.deepEqual(body, { status: 'paid', paymentId: f.payment.id, total: f.payment.amount.total });
  }
  assert.deepEqual(f.calls[0], [
    'https://api.portone.io/payments/' + f.payment.id,
    'PortOne ' + f.env.PORTONE_API_SECRET,
  ]);
  assert.equal(f.writes(), 2);
  assert.equal((await f.webhook('Transaction.Cancelled')).status, 503);
  f.payment.status = 'CANCELLED';
  await f.webhook('Transaction.Cancelled');
  f.payment.status = 'PAID';
  await f.complete();
  assert.equal(f.status(), 'cancelled');
  assert.equal(f.writes(), 3);
});

test('browser and webhook never confirm wrong amount, currency, store, method or channel', async () => {
  for (const bad of [
    { amount: { total: 1 } },
    { currency: 'USD' },
    { storeId: 'other' },
    { method: { type: 'PaymentMethodVirtualAccount' } },
    { channel: { key: 'other' } },
  ]) {
    const f = fixture();
    await f.create();
    Object.assign(f.payment, bad);
    assert.equal((await f.complete()).status, 409);
    assert.equal((await f.webhook()).status, 409);
    assert.equal(f.status(), 'pending');
  }
});

test('client status is ignored, READY stays pending and FAILED can be retried', async () => {
  const f = fixture();
  await f.create();
  f.payment.status = 'READY';
  assert.equal((await f.complete()).status, 202);
  assert.equal(f.status(), 'pending');
  f.payment.status = 'FAILED';
  await f.webhook('Transaction.Failed');
  assert.equal(f.status(), 'failed');
  f.payment.status = 'PAID';
  await f.complete();
  assert.equal(f.status(), 'paid');
});

test('guest lookup requires order number and matching phone, masks personal data', async () => {
  const f = fixture();
  await f.create();
  await f.complete();
  const wrong = await f.send('lookup', JSON.stringify({ paymentId: f.payment.id, phone: '010-9999-9999' }));
  assert.equal(wrong.status, 404);
  assert.deepEqual(await wrong.json(), { error: 'not_found' });
  const noPhone = await f.send('lookup', JSON.stringify({ paymentId: f.payment.id }));
  assert.equal(noPhone.status, 404);
  const res = await f.send('lookup', JSON.stringify({ paymentId: f.payment.id, phone: '+82 10-0000-0000' }));
  assert.equal(res.status, 200);
  const order = await res.json();
  assert.equal(order.status, 'paid');
  assert.equal(order.cancellable, true);
  assert.equal(order.total, f.payment.amount.total);
  assert.equal(order.items[0].quantity, 2);
  assert.equal(order.customer.phone, '010-****-0000');
  assert.ok(!JSON.stringify(order).includes('mock@example.invalid'));
});

test('guest can cancel a paid order once; pending orders are not cancellable', async () => {
  const f = fixture();
  await f.create();
  const pending = await f.send('cancel', JSON.stringify({ paymentId: f.payment.id, phone: data.phone }));
  assert.equal(pending.status, 409);
  await f.complete();
  const wrongPhone = await f.send('cancel', JSON.stringify({ paymentId: f.payment.id, phone: '010-9999-9999' }));
  assert.equal(wrongPhone.status, 404);
  assert.equal(f.status(), 'paid');
  const res = await f.send('cancel', JSON.stringify({ paymentId: f.payment.id, phone: data.phone, reason: '단순 변심' }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'cancelled');
  assert.equal(f.status(), 'cancelled');
  assert.ok(f.calls.some(([url]) => url.endsWith('/cancel')));
  const again = await f.send('cancel', JSON.stringify({ paymentId: f.payment.id, phone: data.phone }));
  assert.equal(again.status, 200);
  assert.equal((await again.json()).alreadyCancelled, true);
});
