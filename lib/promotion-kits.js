const catalog = require('./catalog');
const { CartError } = require('./cart');

/** Merchandising only: SKU groups do not establish audience or discount eligibility. */
function promotionKits(cat, definitions, { promotionId, cart, nowMs = Date.now() }) {
  if (!promotionId && !cart) {
    throw new CartError('Choose a promotion or provide a cart to find related kits.', 'KIT_INPUT');
  }
  const matches = (item, sku) => item.sku === sku || item.parentSku === sku;
  const kits = definitions.filter((promotion) => (
    promotion.enabled && promotion.mode === 'automatic'
    && promotion.target?.kind === 'skus' && promotion.target.values.length > 1
    && (!promotionId || promotion.id === promotionId)
    && (!promotion.startsAt || Date.parse(promotion.startsAt) <= nowMs)
    && (!promotion.endsAt || nowMs < Date.parse(promotion.endsAt))
    && (promotionId || (cart?.items || []).some((item) => (
      promotion.target.values.some((sku) => matches(item, sku))
    )))
  )).map((promotion) => ({
    promotion_id: promotion.id,
    name: promotion.name,
    products: [...new Set(promotion.target.values)].map((sku) => {
      const product = catalog.viewForSku(cat, sku);
      if (!product) throw new CartError('A kit product is no longer available.', 'KIT_UNAVAILABLE');
      return {
        sku,
        product,
        cart_quantity: (cart?.items || []).filter((item) => matches(item, sku))
          .reduce((sum, item) => sum + item.quantity, 0),
      };
    }),
  })).filter((kit) => (
    promotionId || (kit.products.some((item) => item.cart_quantity > 0)
      && kit.products.some((item) => item.cart_quantity === 0))
  ));
  if (promotionId && !kits.length) {
    throw new CartError('This promotion kit is not currently available.', 'KIT_UNAVAILABLE');
  }
  return kits;
}

module.exports = { promotionKits };
