const { createMemoryStore } = require('../lib/store');
const { importCatalog } = require('../lib/importer');
const { loadCatalog, resetCatalogCache } = require('../lib/catalog');
const { migrateLegacyPromotions } = require('../lib/promotions');
const { createCart } = require('../lib/cart');
const { promotionKits } = require('../lib/promotion-kits');
const { runGraphQL } = require('../lib/graphql-server');
const CATALOG = require('../data/catalog.json');

const NOW = Date.parse('2026-11-28T00:00:00Z');
const ID = 'prm_252c7a623a5a0e42ac91e565a5d04d8c';
const promotion = {
  id: ID, enabled: true, mode: 'automatic', name: 'Send Climb Kit (Planner, 20% off)',
  target: { kind: 'skus', values: ['WKND-JKT-004', 'WKND-PCK-004', 'WKND-PNT-002'] },
  discount: { kind: 'percentage', basisPoints: 2000 },
  audienceRestriction: { environment: 'production', key: 'climbing-planner', version: 1 },
};
let store;
let cat;
beforeEach(async () => {
  resetCatalogCache();
  store = createMemoryStore();
  await importCatalog(store, CATALOG, { replace: true });
  await migrateLegacyPromotions(store);
  cat = await loadCatalog(store, { fresh: true });
});

test('a selected pants variant counts for its parent without inventing a bundle or grant', () => {
  const items = [{ sku: 'WKND-PNT-002-BASA-M', parentSku: 'WKND-PNT-002', quantity: 2 }];
  const kits = promotionKits(cat, [promotion], { cart: { items }, nowMs: NOW });
  expect(kits).toHaveLength(1);
  expect(kits[0].products.map((p) => [p.sku, p.cart_quantity])).toEqual([
    ['WKND-JKT-004', 0], ['WKND-PCK-004', 0], ['WKND-PNT-002', 2],
  ]);
  expect(kits[0].products[2].product.__typename).toBe('ComplexProductView');
  expect(kits[0]).not.toHaveProperty('saving');
  expect(items[0].sku).toBe('WKND-PNT-002-BASA-M');
  expect(promotion.target.kind).toBe('skus');
  expect(promotion.audienceRestriction.key).toBe('climbing-planner');
});

test('explicit variant targets do not treat a different size as present', () => {
  const selected = { ...promotion, target: { kind: 'skus', values: ['WKND-PNT-002-BASA-M', 'WKND-PCK-004'] } };
  const kits = promotionKits(cat, [selected], {
    promotionId: ID, cart: { items: [{ sku: 'WKND-PNT-002-BASA-L', parentSku: 'WKND-PNT-002', quantity: 1 }] },
  });
  expect(kits[0].products[0].cart_quantity).toBe(0);
  expect(kits[0].products[0].product.sku).toBe('WKND-PNT-002-BASA-M');
  expect(kits[0].products[0].product.__typename).toBe('SimpleProductView');
});

test('empty, unrelated and complete carts have no suggestions; named landing pages still work', () => {
  [[], [{ sku: 'unrelated', quantity: 1 }], promotion.target.values.map((sku) => ({ sku, quantity: 1 }))]
    .forEach((items) => expect(promotionKits(cat, [promotion], { cart: { items }, nowMs: NOW })).toEqual([]));
  expect(promotionKits(cat, [promotion], { promotionId: ID, nowMs: NOW })).toHaveLength(1);
});

test.each([
  { enabled: false }, { mode: 'coupon' }, { target: { kind: 'bundle', values: [] } },
  { startsAt: new Date(NOW + 1).toISOString() }, { endsAt: new Date(NOW).toISOString() },
])('unavailable promotion %j fails explicitly on a named landing page', (change) => {
  expect(() => promotionKits(cat, [{ ...promotion, ...change }], { promotionId: ID, nowMs: NOW }))
    .toThrow('not currently available');
});

test('GraphQL returns catalog options, enforces cart ownership, is uncacheable and does not write', async () => {
  await store.collection('promotions').insertOne({ _id: ID, ...promotion });
  const cart = await createCart(store);
  await store.collection('carts').updateOne({ id: cart.id }, { $set: { items: [{
    uid: 'pants', sku: 'WKND-PNT-002-BASA-M', parentSku: 'WKND-PNT-002', quantity: 1,
  }] } });
  const saved = await store.collection('carts').findOne({ id: cart.id });
  const query = `query($cart:String,$promotion:String){wkndPromotionKits(cart_id:$cart,promotion_id:$promotion){
    promotion_id products{sku cart_quantity product{__typename sku
      ...on ComplexProductView{options{id title values{id title}}}}}}}`;
  const result = await runGraphQL({ query, variables: { cart: cart.id } }, { store });
  expect(result.body.errors).toBeUndefined();
  expect(result.cacheable).toBe(false);
  expect(result.body.data.wkndPromotionKits[0].products[2].cart_quantity).toBe(1);
  expect(result.body.data.wkndPromotionKits[0].products[2].product.options).not.toHaveLength(0);
  expect(await store.collection('carts').findOne({ id: cart.id })).toEqual(saved);
  await store.collection('carts').updateOne({ id: cart.id }, { $set: { customerSub: 'another-shopper' } });
  const denied = await runGraphQL({ query, variables: { cart: cart.id } }, { store });
  expect(denied.body.errors).toHaveLength(1);
  expect(denied.body.data).toBeNull();
  const missingInput = await runGraphQL({ query, variables: {} }, { store });
  expect(missingInput.body.errors[0].extensions.code).toBe('KIT_INPUT');
});
