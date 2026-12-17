// 배송비 정책 (2026-12-17 확정: 3만원 이상 무료배송). 주문서, 구매 안내, 서버가 함께 사용합니다.
export const shipping = Object.freeze({ fee: 3000, freeFrom: 30000 });
export const shippingFor = subtotal => subtotal >= shipping.freeFrom ? 0 : shipping.fee;

// 포트원 V2 공개 식별자만 입력. API 및 웹훅 시크릿은 Pages Secrets 전용.
export const channel = Object.freeze({ storeId: 'store-d6fc1bc0-957d-469a-88f3-bfcd29f31019', channelKey: 'channel-key-55da70b9-63c4-446f-8cfa-023146429ee7' });
