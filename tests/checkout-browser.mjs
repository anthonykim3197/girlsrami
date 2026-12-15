import { chromium } from 'playwright-core';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const read = (file) => fs.readFileSync('dist/' + file, 'utf8');
// Build first. Fulfill every request locally, including SDK, configuration and API.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const csp = read('_headers').match(/Content-Security-Policy: (.*)/)[1];
try {
  for (const mobile of [false, true]) {
    const page = await browser.newPage({
      viewport: { width: mobile ? 390 : 1300, height: 820 },
      isMobile: mobile,
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (e) => {
      errors.push(e.message);
      console.log('error', e.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().startsWith('Failed to load'))
        console.log(msg.text().slice(0, 150));
    });
    const id = 'gr-' + '1'.repeat(32);
    let created = 0,
      completed = 0;
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url()),
        path = u.pathname.slice(1);
      if (u.host === 'cdn.portone.io')
        return route.fulfill({
          contentType: 'application/javascript',
          body: `window.PortOne={requestPayment:async payload=>{sessionStorage.setItem('sdk',JSON.stringify(payload));${mobile ? "location.href=payload.redirectUrl+'&paymentId='+payload.paymentId; await new Promise(()=>{})" : 'return {paymentId:payload.paymentId}'}}}`,
        });
      if (u.host !== 'example.invalid') return route.abort();
      if (path === 'config.json') return route.fulfill({ json: {} });
      if (path === 'api/orders') {
        const b = route.request().postDataJSON();
        assert.ok(b.terms && b.privacy);
        assert.equal(b.items[0].quantity, 4);
        created++;
        return route.fulfill({
          status: 201,
          json: { paymentId: id, orderName: 'mock', subtotal: 51600, shippingFee: 0, total: 51600 },
        });
      }
      if (path === 'api/payments/complete') {
        completed++;
        assert.deepEqual(route.request().postDataJSON(), { paymentId: id });
        return route.fulfill({ json: { status: 'paid', paymentId: id, total: 51600 } });
      }
      if (path === 'checkout-config.js')
        return route.fulfill({
          contentType: 'application/javascript',
          body: read(path).replace(
            /export const channel = .*/,
            "export const channel = {storeId:'mock-store',channelKey:'mock-channel'};",
          ),
        });
      const file = path === 'order-complete' ? path + '.html' : path;
      if (!/^[a-zA-Z0-9_./-]+$/.test(file) || file.includes('..') || !fs.existsSync('dist/' + file))
        return route.abort();
      return route.fulfill({ path: 'dist/' + file, headers: { 'content-security-policy': csp } });
    });
    await page.goto('https://example.invalid/checkout.html');
    assert.ok(await page.locator('#order').isHidden());
    await page.goto('https://example.invalid/product-cable-vneck-knit.html');
    if (mobile) await page.click('#buy-mobile');
    else {
      await page.click('#add-cart');
      await page.waitForFunction(() =>
        document.querySelector('#product-cart-status').textContent.includes('담았'),
      );
      await page.goto('https://example.invalid/cart.html');
      await page.getByText('자사몰 주문하기').click();
    }
    await page.waitForSelector('#order');
    assert.equal(await page.textContent('#total'), '15,900원');
    await page.fill('#lines input', '4');
    assert.equal(await page.textContent('#total'), '51,600원');
    await page.click('#pay');
    assert.equal(created, 0);
    for (const [key, value] of Object.entries({
      name: '테스트',
      phone: '01000000000',
      email: 'mock@example.invalid',
      recipient: '테스트',
      recipientPhone: '01000000000',
      zip: '00000',
      address: '모의주소',
    }))
      await page.fill('[name=' + key + ']', value);
    await page.check('input[name=terms]');
    await page.check('input[name=privacy]');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click('#pay');
    await page.getByText('주문이 완료되었습니다').waitFor();
    const payload = await page.evaluate(() => JSON.parse(sessionStorage.getItem('sdk')));
    assert.equal(payload.payMethod, 'CARD');
    assert.equal(payload.currency, 'CURRENCY_KRW');
    assert.equal(payload.totalAmount, 51600);
    assert.equal(payload.customer.email, 'mock@example.invalid');
    assert.equal(payload.paymentId, id);
    assert.equal(created, 1);
    assert.equal(completed, 1);
    assert.equal(await page.textContent('#paid-total'), '결제금액 51,600원');
    if (!mobile) assert.equal(await page.evaluate(() => localStorage.getItem('gr-guest-cart')), null);
    assert.deepEqual(errors, []);
    console.log('passed', mobile ? 'mobile direct redirect' : 'desktop guest cart');
    await page.close();
  }
} finally {
  await browser.close();
}
