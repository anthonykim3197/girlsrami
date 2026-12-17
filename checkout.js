import { channel, shipping, shippingFor } from './checkout-config.js';
import { clearPaidDraft } from './checkout-cart.js';

const byId = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

async function post(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new Error('주문 정보와 상품 옵션을 확인해 주세요. 잠시 후 다시 시도해 주세요.');
  return response.json();
}

function checkout() {
  const draft = 'checkout-' + params.get('draft');
  const { items } = JSON.parse(sessionStorage.getItem(draft));
  if (!items.length) throw new Error();
  const form = byId('order'),
    pay = byId('pay'),
    result = byId('result');
  const products = items.map(({ id, color, size, quantity }) => {
    const p = GR.byId(id);
    if (
      !p ||
      p.sizePending ||
      !p.colors.includes(color) ||
      !p.sizes.some((s) => (s.label || s) === size) ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > p.stock
    )
      throw new Error();
    return p;
  });
  const prices = items.map(({ color, size, quantity }, i) => {
    const row = document.createElement('div');
    row.className = 'line';
    row.innerHTML =
      '<div><strong></strong><p></p><b></b></div><label>수량<input type="number" min="1" required></label>';
    row.querySelector('strong').textContent = products[i].name;
    row.querySelector('p').textContent = color + ' · ' + size;
    const input = row.querySelector('input');
    input.max = Math.min(99, products[i].stock);
    input.value = quantity;
    input.oninput = () => {
      items[i].quantity = input.validity.valid ? input.valueAsNumber : 0;
      update();
    };
    byId('lines').append(row);
    return row.querySelector('b');
  });
  function update() {
    let subtotal = 0;
    items.forEach((line, i) => {
      const amount = line.quantity * products[i].price;
      subtotal += amount;
      prices[i].textContent = GR.fmt(amount);
    });
    const fee = shippingFor(subtotal);
    byId('subtotal').textContent = GR.fmt(subtotal);
    byId('fee').textContent = fee ? GR.fmt(fee) : '무료';
    byId('free-shipping').textContent =
      subtotal >= shipping.freeFrom
        ? '무료배송으로 주문해요.'
        : `무료배송까지 ${GR.fmt(shipping.freeFrom - subtotal)} 남았어요.`;
    byId('total').textContent = GR.fmt(subtotal + fee);
    pay.textContent = GR.fmt(subtotal + fee) + ' 결제하기';
    return { subtotal, fee };
  }
  update();
  byId('draft-status').hidden = true;
  form.hidden = false;
  if (!channel.storeId || !channel.channelKey) {
    result.textContent = '카드 결제 준비 중입니다. 상품 페이지에서 스마트스토어를 이용해 주세요.';
    return;
  }
  pay.disabled = false;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (pay.disabled) return;
    if (!window.PortOne?.requestPayment) {
      result.textContent = '결제 모듈을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.';
      return;
    }
    const fields = Object.fromEntries(new FormData(form));
    const { subtotal, fee } = update();
    pay.disabled = true;
    form.inert = true;
    result.textContent = '주문을 확인하고 있어요.';
    try {
      const order = await post('/api/orders', {
        ...fields,
        items,
        terms: fields.terms === 'on',
        privacy: fields.privacy === 'on',
      });
      if (order.subtotal !== subtotal || order.shippingFee !== fee || order.total !== subtotal + fee)
        throw new Error('결제금액이 변경되었습니다. 새로고침 후 다시 확인해 주세요.');
      const { paymentId, orderName, total } = order;
      sessionStorage.setItem(paymentId, draft);
      const redirect = new URL('/order-complete', location.origin);
      redirect.searchParams.set('order', paymentId);
      result.textContent = '카드 결제를 진행해 주세요.';
      try {
        // Both success and error responses must be reconciled on the server.
        const response = await PortOne.requestPayment({
          ...channel,
          paymentId,
          orderName,
          totalAmount: total,
          currency: 'CURRENCY_KRW',
          payMethod: 'CARD',
          redirectUrl: redirect.href,
          customer: {
            fullName: fields.name.trim(),
            phoneNumber: fields.phone.replace(/[- ().]/g, '').replace(/^\+?82(0?)(?=1[016789])/, '0'),
            email: fields.email.trim(),
          },
          bypass: { inicis_v2: { acceptmethod: ['noeasypay'], P_RESERVED: ['noeasypay=Y'] } },
        });
        // On a redirect the browser SDK owns the navigation.
        if (!response) return;
        if (response.code !== undefined) redirect.searchParams.set('error', '1');
      } catch {
        redirect.searchParams.set('error', '1');
      }
      location.replace(redirect.href);
    } catch (error) {
      result.textContent = error.message;
      form.inert = false;
      pay.disabled = false;
    }
  };
}

async function complete() {
  const paymentId = params.get('order') || params.get('paymentId');
  const title = byId('outcome'),
    message = byId('message'),
    retry = byId('retry');
  if (
    !/^gr-[a-f0-9]{32}$/.test(paymentId) ||
    (params.has('paymentId') && params.get('paymentId') !== paymentId)
  ) {
    title.textContent = '주문번호를 확인해 주세요.';
    return;
  }
  byId('reference').textContent = '주문번호 ' + paymentId;
  retry.hidden = true;
  title.textContent = '결제 확인 중';
  try {
    const order = await post('/api/payments/complete', { paymentId });
    if (order.status === 'paid' && order.paymentId === paymentId) {
      title.textContent = '주문이 완료되었습니다';
      byId('paid-total').textContent = '결제금액 ' + GR.fmt(order.total);
      message.textContent =
        '결제 확인 후 영업일 기준 1~3일 이내 출고 예정입니다. 문의를 위해 주문번호를 보관해 주세요.';
      try {
        clearPaidDraft(paymentId);
      } catch {
        /* Storage may be unavailable on mobile return. */
      }
      return;
    }
    if (['failed', 'cancelled'].includes(order.status)) {
      title.textContent = order.status === 'cancelled' ? '결제가 취소되었습니다' : '결제에 실패했습니다';
      message.textContent = '다시 주문하려면 상품 페이지 또는 장바구니로 돌아가 주세요.';
      return;
    }
  } catch {
    /* A timeout is not proof of failure. */
  }
  title.textContent =
    params.has('code') || params.has('error')
      ? '결제창에서 오류 또는 중단이 발생했습니다'
      : '결제 확인이 필요합니다';
  message.textContent =
    '결제창을 닫았거나 확인이 지연되고 있어요. 중복 결제를 피하려면 다시 주문하기 전 상태를 확인하거나 주문번호로 문의해 주세요.';
  retry.hidden = false;
  retry.onclick = complete;
}

if (byId('order')) {
  try {
    checkout();
  } catch {
    byId('draft-status').textContent =
      '주문할 상품을 확인할 수 없어요. 상품과 옵션을 다시 선택해 주세요.';
  }
} else {
  complete();
}
