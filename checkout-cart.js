import { shipping } from './checkout-config.js';

const guestKey = 'gr-guest-cart';

export function freeShippingMessage(subtotal) {
  return subtotal >= shipping.freeFrom
    ? '무료배송으로 주문해요.'
    : `무료배송까지 ${GR.fmt(shipping.freeFrom - subtotal)} 남았어요.`;
}
const guestItems = () => JSON.parse(localStorage.getItem(guestKey) || '[]');

export function startCheckout(items, source) {
  // Keep separate drafts for tabs and history entries. Never persist contact details here.
  const id = crypto.randomUUID();
  sessionStorage.setItem('checkout-' + id, JSON.stringify({ items, source }));
  location.assign('checkout.html?draft=' + id);
}

export function addGuest(id, color, size, quantity) {
  const items = guestItems();
  const line = items.find((row) => row.id === id && row.color === color && row.size === size);
  if (line) line.quantity += quantity;
  else items.push({ id, color, size, quantity });
  if (items.length > 100 || items.some((row) => row.quantity > 99))
    throw new Error('장바구니 수량을 확인해 주세요.');
  localStorage.setItem(guestKey, JSON.stringify(items));
}

export function clearPaidDraft(paymentId) {
  const draft = sessionStorage.getItem(paymentId);
  if (!draft) return;
  const saved = JSON.parse(sessionStorage.getItem(draft) || 'null');
  if (saved?.source === 'guest' && JSON.stringify(saved.items) === localStorage.getItem(guestKey))
    localStorage.removeItem(guestKey);
  sessionStorage.removeItem(draft);
  sessionStorage.removeItem(paymentId);
}

export function orderButton(root, items, source) {
  const button = document.createElement('button');
  button.className = 'btn btn-accent';
  button.textContent = '자사몰 주문하기';
  button.onclick = () => {
    try {
      startCheckout(items, source);
    } catch {
      button.textContent = '브라우저 저장 공간을 허용해 주세요.';
    }
  };
  root.prepend(button);
  const prices = items.map((item) => GR.byId?.(item.id)?.price);
  if (prices.every((price) => Number.isFinite(price))) {
    const note = document.createElement('p');
    note.className = 'notice';
    note.textContent = freeShippingMessage(
      items.reduce((sum, item, i) => sum + prices[i] * item.quantity, 0),
    );
    button.after(note);
  }
}

export function guestCart(root, products) {
  const items = guestItems();
  const list = document.createElement('section');
  list.className = 'stack';
  root.append(list);
  if (!items.length) {
    list.innerHTML =
      '<p>아직 담은 상품이 없어요.</p><a class="btn btn-accent" href="shop.html">상품 둘러보기</a>';
    return;
  }
  for (const [index, item] of items.entries()) {
    const p = products.find((p) => p.id === item.id);
    const row = document.createElement('article');
    row.className = 'panel';
    const label = document.createElement('p');
    label.textContent = p
      ? [p.name, item.color, item.size, item.quantity + '개', GR.fmt(p.price * item.quantity)].join(
          ' · ',
        )
      : '판매 종료 상품';
    const remove = document.createElement('button');
    remove.className = 'btn btn-light';
    remove.textContent = '삭제';
    remove.onclick = () => {
      items.splice(index, 1);
      localStorage.setItem(guestKey, JSON.stringify(items));
      list.remove();
      guestCart(root, products);
    };
    row.append(label, remove);
    list.append(row);
  }
  orderButton(list, items, 'guest');
}
