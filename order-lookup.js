(() => {
  const byId = (id) => document.getElementById(id);
  const form = byId('lookup-form'), detail = byId('order-detail');
  const statusLabels = {
    pending: '결제 확인 중', paid: '결제 완료 · 배송 준비 중',
    failed: '결제 실패', cancelled: '취소 완료',
  };
  let credentials = null;
  const won = (n) => n.toLocaleString('ko-KR') + '원';
  async function post(url, body) {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || 'failed'), { status: response.status, data });
    return data;
  }
  function render(order) {
    detail.hidden = false;
    byId('order-status').textContent = statusLabels[order.status] || order.status;
    byId('order-meta').textContent = '주문번호 ' + order.paymentId + ' · 주문일 ' + String(order.orderedAt || '').slice(0, 10);
    const items = byId('order-items');
    items.replaceChildren(...order.items.map((item) => {
      const row = document.createElement('div');
      row.className = 'line';
      const left = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = item.name;
      const opt = document.createElement('p'); opt.textContent = item.color + ' · ' + item.size + ' · ' + item.quantity + '개';
      left.append(name, opt);
      const price = document.createElement('b'); price.textContent = won(item.price * item.quantity);
      row.append(left, price);
      return row;
    }));
    byId('order-subtotal').textContent = won(order.subtotal);
    byId('order-fee').textContent = order.shippingFee ? won(order.shippingFee) : '무료';
    byId('order-total').textContent = won(order.total);
    byId('order-shipping').textContent =
      '받는 분 ' + order.shipping.recipient + ' · ' + order.shipping.phone + ' · ' + order.shipping.address;
    byId('cancel-form').hidden = !order.cancellable;
  }
  const preset = new URLSearchParams(location.search).get('order');
  if (preset) form.paymentId.value = preset;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const btn = byId('lookup-btn'), result = byId('lookup-result');
    credentials = { paymentId: form.paymentId.value.trim(), phone: form.phone.value.trim() };
    btn.disabled = true; result.textContent = '조회하고 있어요.';
    try {
      render(await post('/api/order-lookup', credentials));
      result.textContent = '';
    } catch (error) {
      detail.hidden = true;
      result.textContent = error.status === 429
        ? '조회 시도가 많아 잠시 제한됐어요. 10분 뒤 다시 시도해 주세요.'
        : '주문번호와 휴대폰 번호를 확인해 주세요.';
    } finally { btn.disabled = false; }
  };
  byId('cancel-form').onsubmit = async (event) => {
    event.preventDefault();
    if (!credentials || !confirm('주문을 취소하고 전액 환불받을까요?')) return;
    const btn = byId('cancel-btn'), result = byId('cancel-result');
    btn.disabled = true; result.textContent = '취소하고 있어요.';
    try {
      const order = await post('/api/order-cancel', {
        ...credentials, reason: event.target.reason.value.trim(),
      });
      render(order);
      result.textContent = '취소가 완료됐어요. 카드 환불은 카드사에 따라 며칠 걸릴 수 있어요.';
    } catch (error) {
      result.textContent = error.data?.error === 'not_cancellable'
        ? '이미 배송이 시작됐거나 취소할 수 없는 상태예요. 톡톡으로 문의해 주세요.'
        : '취소에 실패했어요. 잠시 후 다시 시도하거나 톡톡으로 문의해 주세요.';
    } finally { btn.disabled = false; }
  };
})();
