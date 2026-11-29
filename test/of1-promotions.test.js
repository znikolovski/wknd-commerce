const { createMemoryStore } = require('../lib/store');
const { importCatalog } = require('../lib/importer');
const { loadCatalog, resetCatalogCache, priceFor } = require('../lib/catalog');
const { migrateLegacyPromotions, loadPromotionRuntime, createPromotionService } = require('../lib/promotions');
const { randomUUID } = require('node:crypto');
const { createCart } = require('../lib/cart');
const { bundleId } = require('../lib/bundles');
const { runGraphQL } = require('../lib/graphql-server');
const { validatePromotionInput, relevantContent, contextualPromotions } = require('../lib/of1-promotions');
const CATALOG = require('../data/catalog.json');

const NOW = Date.parse('2026-11-28T00:00:00.000Z');
const ID = 'prm_252c7a623a5a0e42ac91e565a5d04d8c';
const promotion = {
  id: ID, revision: 1, enabled: true, mode: 'automatic', name: 'Send Climb Kit',
  target: { kind: 'skus', values: ['WKND-JKT-004', 'WKND-PCK-004', 'WKND-PNT-002'] },
  discount: { kind: 'percentage', basisPoints: 2000 }, startsAt: null, endsAt: null,
};
const hit = (slug, score = 0.9) => ({ path: `/blog/${slug}`, title: 'Published adventure', score });
const liveClimbingHits = [
  { path: '/shop/products/crag-climbing-pants', title: 'Crag Climbing Pants', score: 0.724 },
  { path: '/shop/products/crag-pack-30l', title: 'Crag Pack 30L', score: 0.714 },
  { path: '/shop/products/crag-belay-gloves', title: 'Crag Belay Gloves', score: 0.705 },
  { path: '/shop/products/summit-belay-parka', title: 'Summit Belay Parka', score: 0.702 },
];
const response = (results) => ({ ok: true, text: async () => JSON.stringify({ results }) });
let store;
let cat;
let time;
beforeEach(async () => {
  time = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  resetCatalogCache();
  store = createMemoryStore();
  await importCatalog(store, CATALOG, { replace: true });
  await migrateLegacyPromotions(store);
  cat = await loadCatalog(store, { fresh: true });
});
afterEach(() => time.mockRestore());
const read = (definitions = [promotion], input = {}, fetchImpl = jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')])), cart = { items: [] }, trust = () => ({ ok: true })) => (
  contextualPromotions(cat, cart, { definitions, nowMs: NOW, trust }, validatePromotionInput({ query: 'A vertical granite expedition', ...input }), {
    namespace: '28538-wkndcommerce-stage', fetchImpl,
  })
);

test('semantic published adventure tags retrieve existing SKU kit without lexical promotion mapping', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')]));
  const result = await read([promotion], {}, fetchImpl);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ promotion_id: ID, revision: 1, kind: 'SKU_GROUP', saving: null, quote_expires_at: null });
  expect(result[0].products.map((p) => [p.sku, p.quantity])).toEqual(promotion.target.values.map((sku) => [sku, 1]));
  expect(result[0].products[0].product.__typename).toBe('ComplexProductView');
  expect(fetchImpl.mock.calls[0][0]).toBe('https://28538-wkndcommerce-stage.adobeioruntime.net/api/v1/web/commerce/content-ai/search');
  expect(JSON.parse(fetchImpl.mock.calls[0][1].body).query).toEqual({ type: 'vector', text: 'A vertical granite expedition' });
  expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
});

test('live-style PDP vector results resolve actual catalog URL keys and return only targeted products', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(response(liveClimbingHits));
  const result = await read([promotion], { query: 'Plan a climbing weekend' }, fetchImpl);
  expect(result).toHaveLength(1);
  expect(result[0].products.map((p) => p.sku)).toEqual(['WKND-PCK-004', 'WKND-PNT-002']);
  expect(result[0].products.find((p) => p.sku === 'WKND-PNT-002').product.name).toBe('Crag Climbing Pants');
  expect(result[0]).toMatchObject({ kind: 'SKU_GROUP', saving: null, quote_expires_at: null });
  const variants = {
    ...promotion, target: { kind: 'skus', values: [
      'WKND-PNT-002-BASA-M', cat.bySku.get('WKND-PCK-004').variants[0].sku,
    ] },
  };
  expect((await read([variants], { query: 'Plan a climbing weekend' }, fetchImpl))[0].products.map((p) => p.sku))
    .toEqual(variants.target.values);
});

test.each([
  { query: 'Compare climbing gear under AUD 100' },
  { query: 'Show those instead', history: ['Compare pants under AUD 100'] },
])('existing discovery budget suppresses incompatible current/history candidates: %j', async (input) => {
  expect(await read([promotion], input, jest.fn().mockResolvedValue(response(liveClimbingHits)))).toEqual([]);
});

test('actual resolver suppresses both configurable parents for the exact mixed planning budget payload', async () => {
  await store.collection('prices').updateOne({ sku: 'WKND-PNT-002' }, { $set: { regular: 129, special: null } });
  await store.collection('prices').updateOne({ sku: 'WKND-PCK-004' }, { $set: { regular: 179, special: null } });
  const seeded = await createPromotionService({ store, loadCatalog: async () => cat }).createPromotion({
    actor: { kind: 'ims-operator', subject: 'browser-fixture', orgId: 'OFFLINE@AdobeOrg' },
    correlationId: randomUUID(),
  }, {
    idempotencyKey: randomUUID(),
    promotion: {
      name: 'Public climbing gear budget', enabled: true, mode: 'automatic',
      discount: { kind: 'percentage', basisPoints: 2000 },
      target: { kind: 'skus', values: ['WKND-PNT-002', 'WKND-PCK-004'] },
      audienceRestriction: null,
    },
  });
  expect(seeded.ok).toBe(true);
  const query = `query($query:String!,$history:[String!],$adventures:[String!],$skus:[String!],$cart:String){
    wkndOf1Promotions(query:$query,history:$history,adventure_slugs:$adventures,product_skus:$skus,cart_id:$cart){
      promotion_id max_price products{sku product{__typename sku}}}}`;
  const variables = {
    query: 'Plan a climbing weekend with gear under $100',
    history: [], adventures: ['patagonia-trek'], skus: [], cart: null,
  };
  const deps = {
    store, namespace: '28538-wkndcommerce-stage',
    contentSearchFetchImpl: jest.fn().mockResolvedValue(response(liveClimbingHits)),
  };
  const unrestricted = await runGraphQL({
    query, variables: { ...variables, query: 'Plan a climbing weekend with gear' },
  }, deps);
  expect(unrestricted.body.errors).toBeUndefined();
  expect(unrestricted.body.data.wkndOf1Promotions[0].max_price).toBeNull();
  expect(unrestricted.body.data.wkndOf1Promotions[0].products).toEqual([
    { sku: 'WKND-PCK-004', product: { __typename: 'ComplexProductView', sku: 'WKND-PCK-004' } },
    { sku: 'WKND-PNT-002', product: { __typename: 'ComplexProductView', sku: 'WKND-PNT-002' } },
  ]);
  const constrained = await runGraphQL({ query, variables }, deps);
  expect(constrained.body.errors).toBeUndefined();
  expect(constrained.body.data.wkndOf1Promotions).toEqual([]);
  expect(constrained.cacheable).toBe(false);
  const affordable = await runGraphQL({
    query, variables: { ...variables, query: 'Plan a climbing weekend with gear under $300' },
  }, deps);
  expect(affordable.body.errors).toBeUndefined();
  expect(affordable.body.data.wkndOf1Promotions[0].max_price).toBe(299.99);
});

test.each([
  '/shop/products/summit-belay-parka',
  '/shop/products/unknown-product',
  '/shop/products/crag-climbing-pants?preview=1',
  'https://evil.test/shop/products/crag-climbing-pants',
])('unrelated or unverified PDP %s cannot infer a target from title, tags or browser hints', async (path) => {
  const fetchImpl = jest.fn().mockResolvedValue(response([{
    path, title: 'Crag Climbing Pants + Crag Pack 30L', score: 0.724,
    sku: 'WKND-PNT-002', price: 1,
  }]));
  expect(await read([promotion], {
    query: 'Plan a climbing weekend',
    adventure_slugs: ['yosemite-rock-climbing'], product_skus: ['WKND-PNT-002', 'WKND-PCK-004'],
  }, fetchImpl)).toEqual([]);
});

test.each([
  [hit('patagonia-trek')], [hit('yosemite-rock-climbing', 0.2)],
  [{ ...hit('yosemite-rock-climbing'), path: '/of1/knowledge/yosemite-rock-climbing' }],
  [{ ...hit('yosemite-rock-climbing'), path: 'https://evil.test/blog/yosemite-rock-climbing' }],
  [{ ...hit('yosemite-rock-climbing'), path: '/blog/yosemite-rock-climbing?preview=1' }],
])('irrelevant or non-published path results cannot force climbing via browser context: %j', async (results) => {
  expect(await read([promotion], {
    query: 'A southern glacier walk', adventure_slugs: ['yosemite-rock-climbing'], product_skus: ['WKND-JKT-004'],
  }, jest.fn().mockResolvedValue(response([results])))).toEqual([]);
});

test.each([
  { enabled: false }, { mode: 'coupon' },
  { startsAt: new Date(NOW + 1).toISOString() }, { endsAt: new Date(NOW - 1).toISOString() },
  { minimumMerchandiseMinor: 100 },
])('disabled, ineligible, dated and minimum-qualified promotions are suppressed: %j', async (change) => {
  expect(await read([{ ...promotion, ...change }])).toEqual([]);
});

test('server trust and current parent/variant stock constrain candidates, not browser audience inputs', async () => {
  expect(await read([promotion], {}, undefined, { items: [] }, () => ({ ok: false }))).toEqual([]);
  const first = cat.bySku.get(promotion.target.values[0]);
  first.variants.forEach((v) => { cat.stockBySku.set(v.sku, { qty: 0 }); });
  const result = await read();
  expect(result[0].products.map((p) => p.sku)).not.toContain(first.sku);
  cat.bySku.get(promotion.target.values[1]).variants.forEach((v) => { v.status = 'disabled'; });
  expect(await read()).toEqual([]);
});

test('the existing runtime accepts only an approved audience and owned customer cart', async () => {
  const restriction = { environment: 'production', key: 'climbing-planner', version: 1 };
  const restricted = { ...promotion, audienceRestriction: restriction, private: {
    demoAudienceApproval: {
      mode: 'target-backed-demo', evidence: false, actor: { kind: 'ims-operator' }, restriction,
    },
  } };
  await store.collection('promotions').insertOne({ _id: ID, ...restricted });
  const customer = { sub: 'shopper' };
  const owned = { customerSub: customer.sub, items: [] };
  const provider = {
    configured: true, environment: 'production',
    resolve: jest.fn().mockResolvedValue({ status: 'member', evidence: false }),
  };
  const runtime = await loadPromotionRuntime(store, { catalog: cat, cart: owned, customer, audienceProvider: provider });
  expect(await read(runtime.definitions, {}, undefined, owned, runtime.trust)).toHaveLength(1);
  expect(provider.resolve).toHaveBeenCalledWith({ customer, registryKey: 'climbing-planner' });
  provider.resolve.mockClear();
  const guest = await loadPromotionRuntime(store, { catalog: cat, cart: { items: [] }, audienceProvider: provider });
  expect(await read(guest.definitions, {}, undefined, { items: [] }, guest.trust)).toEqual([]);
  expect(provider.resolve).not.toHaveBeenCalled();
  provider.resolve.mockResolvedValue({ status: 'unknown', evidence: false });
  const unknown = await loadPromotionRuntime(store, { catalog: cat, cart: owned, customer, audienceProvider: provider });
  expect(await read(unknown.definitions, {}, undefined, owned, unknown.trust)).toEqual([]);
});

test('top-one ranking is deterministic and current query dominates history', async () => {
  const another = { ...promotion, id: 'prm_ffffffffffffffffffffffffffffffff' };
  expect((await read([another, promotion]))[0].promotion_id).toBe(ID);
  const fetchImpl = jest.fn().mockResolvedValue(response([hit('patagonia-trek')]));
  expect(await read([promotion], { query: 'Southern glacier walk', history: ['Granite walls'] }, fetchImpl)).toEqual([]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockReset().mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([hit('yosemite-rock-climbing', 0.95)]));
  expect(await read([promotion], { query: 'What should I wear there?', history: ['old', 'Granite walls', 'A Yosemite trip'] }, fetchImpl)).toHaveLength(1);
  expect(JSON.parse(fetchImpl.mock.calls[1][1].body).query.text).toBe('What should I wear there? | A Yosemite trip | Granite walls');
});

test('merchandising finds the full nearest kit without audience or cart-minimum qualification', async () => {
  const restricted = { ...promotion, minimumMerchandiseMinor: 100000,
    audienceRestriction: { environment: 'production', key: 'climbing-planner', version: 1 } };
  await store.collection('promotions').insertOne({ _id: ID, ...restricted });
  const fetchImpl = jest.fn().mockResolvedValue(response([liveClimbingHits[0]]));
  const query = `query($merchandising:Boolean=false){wkndOf1Promotions(
    query:"Plan a climbing weekend",merchandising:$merchandising){
    promotion_id name kind saving{value currency} quote_expires_at products{sku quantity}}}`;
  const deps = { store, namespace: '28538-wkndcommerce-stage', contentSearchFetchImpl: fetchImpl };
  const ordinary = await runGraphQL({ query }, deps);
  expect(ordinary.body.errors).toBeUndefined();
  expect(ordinary.body.data.wkndOf1Promotions).toEqual([]);
  const result = await runGraphQL({ query, variables: { merchandising: true } }, deps);
  expect(result.body.errors).toBeUndefined();
  expect(result.body.data.wkndOf1Promotions).toEqual([{
    promotion_id: ID, name: promotion.name, kind: 'SKU_GROUP', saving: null, quote_expires_at: null,
    products: promotion.target.values.map((sku) => ({ sku, quantity: 1 })),
  }]);
  expect(result.cacheable).toBe(false);
  expect(await store.collection('carts').find({})).toEqual([]);
  expect(await store.collection('recovery_entitlements').find({})).toEqual([]);
});

test('merchandising keeps whole-kit stock, budget, dates and meaningful relevance constraints', async () => {
  const input = validatePromotionInput({ query: 'A granite expedition' });
  const options = { namespace: '28538-wkndcommerce-stage', merchandising: true,
    fetchImpl: jest.fn().mockResolvedValue(response([liveClimbingHits[0]])) };
  const runtime = { definitions: [promotion], nowMs: NOW, trust: jest.fn(() => ({ ok: false })) };
  const cart = { items: [] };
  expect(await contextualPromotions(cat, cart, runtime, input, options)).toHaveLength(1);
  expect(runtime.trust).not.toHaveBeenCalled();
  for (const change of [{ enabled: false }, { endsAt: new Date(NOW - 1).toISOString() }]) {
    expect(await contextualPromotions(cat, cart, { ...runtime, definitions: [{ ...promotion, ...change }] },
      input, options)).toEqual([]);
  }
  expect(await contextualPromotions(cat, cart, runtime,
    validatePromotionInput({ query: 'Gear under AUD 100' }), options)).toEqual([]);
  expect(await contextualPromotions(cat, cart, runtime, input, {
    ...options, fetchImpl: jest.fn().mockResolvedValue(response([hit('patagonia-trek')])),
  })).toEqual([]);
  cat.bySku.get(promotion.target.values[0]).variants.forEach((v) => {
    cat.stockBySku.set(v.sku, { qty: 0 });
  });
  expect(await contextualPromotions(cat, cart, runtime, input, options)).toEqual([]);
});

test('unqualified bundle merchandising uses exact full quantities and current prices, not stale quotes', async () => {
  const components = [
    { sku: 'WKND-PNT-002-BASA-M', quantity: 2, unitPriceMinor: 1 },
    { sku: cat.bySku.get('WKND-JKT-004').variants[0].sku, quantity: 3, unitPriceMinor: 1 },
  ];
  const bundle = { ...promotion, target: { kind: 'bundle', components,
    bundleId: bundleId(components), currency: 'AUD', quoteExpiresAt: new Date(NOW - 1).toISOString() } };
  const cart = { items: [{ sku: components[0].sku, quantity: 1 }] };
  const input = validatePromotionInput({ query: 'A granite expedition' });
  const options = { namespace: '28538-wkndcommerce-stage', merchandising: true,
    fetchImpl: jest.fn().mockResolvedValue(response([liveClimbingHits[0]])) };
  const runtime = { definitions: [bundle], nowMs: NOW };
  const result = await contextualPromotions(cat, cart, runtime, input, options);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ kind: 'BUNDLE', saving: null, quote_expires_at: null });
  expect(result[0].products.map(({ sku, quantity }) => ({ sku, quantity }))).toEqual(
    components.map(({ sku, quantity }) => ({ sku, quantity })),
  );
  expect(result[0].products[0].product.price.final.amount.value).toBeGreaterThan(0.01);
  expect(cart.items).toEqual([{ sku: components[0].sku, quantity: 1 }]);
  cat.stockBySku.set(components[1].sku, { qty: 2 });
  expect(await contextualPromotions(cat, cart, runtime, input, options)).toEqual([]);
});

test.each([
  {}, { query: ' ' }, { query: 'q'.repeat(501) }, { query: 'q', history: Array(6).fill('q') },
  { query: 'q', history: ['q'.repeat(501)] }, { query: 'q', adventure_slugs: ['../foo'] },
  { query: 'q', adventure_slugs: Array(11).fill('slug') }, { query: 'q', product_skus: Array(21).fill('SKU') },
  { query: 'q', product_skus: ['https://evil.test'] }, { query: 'q', cart_id: '' },
  { query: 'q', history: null },
])('query and context bounds reject %j', (input) => {
  expect(() => validatePromotionInput(input)).toThrow('Invalid bounded');
});

test.each([301, 500])('accepts %i-character current/history queries and prioritizes the provider current-query budget', async (length) => {
  const query = 'q'.repeat(length);
  const history = ['h'.repeat(length)];
  const fetchImpl = jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')]));
  expect(await read([promotion], { query, history }, fetchImpl)).toHaveLength(1);
  expect(JSON.parse(fetchImpl.mock.calls[0][1].body).query.text).toBe(query.slice(0, 300));
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockClear().mockResolvedValue(response([]));
  expect(await read([promotion], { query, history }, fetchImpl)).toEqual([]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test.each([
  { ok: false }, { ok: true, text: async () => '{}' },
  response([hit('yosemite-rock-climbing', 2)]),
  { ok: true, text: async () => '{broken' },
  { ok: true, text: async () => 'a'.repeat(65537) },
])('dependency failures error instead of faking an empty result', async (value) => {
  await expect(read([promotion], {}, jest.fn().mockResolvedValue(value))).rejects.toMatchObject({ code: 'OF1_SEARCH_UNAVAILABLE' });
});

test('empty results are valid, transport failures and missing namespace are explicit', async () => {
  expect(await read([promotion], {}, jest.fn().mockResolvedValue(response([])))).toEqual([]);
  await expect(read([promotion], {}, jest.fn().mockRejectedValue(new Error('deadline')))).rejects.toMatchObject({ code: 'OF1_SEARCH_UNAVAILABLE' });
  await expect(relevantContent({ query: 'test', history: [] }, { namespace: 'https://evil.test' })).rejects.toMatchObject({ code: 'OF1_SEARCH_UNAVAILABLE' });
});

test('streamed dependency bodies are size-bounded before parsing', async () => {
  const valid = new Response(JSON.stringify({ results: [hit('yosemite-rock-climbing')] }));
  expect(await read([promotion], {}, jest.fn().mockResolvedValue(valid))).toHaveLength(1);
  const oversized = new Response('a'.repeat(65537));
  await expect(read([promotion], {}, jest.fn().mockResolvedValue(oversized))).rejects.toMatchObject({ code: 'OF1_SEARCH_UNAVAILABLE' });
});

test('bundle uses exact approved quantities, current runtime quote and evaluator saving without writes', async () => {
  const skus = ['WKND-PNT-002-BASA-M', cat.bySku.get('WKND-JKT-004').variants[0].sku];
  const components = skus.map((sku, i) => ({
    sku, quantity: i + 2, unitPriceMinor: Math.round(priceFor(cat, sku, cat.byVariantSku.get(sku).parent.sku).final * 100),
  }));
  const bundle = {
    ...promotion, target: { kind: 'bundle', bundleId: bundleId(components), experimentId: null, currency: 'AUD',
      components, quoteExpiresAt: new Date(NOW - 1).toISOString(), safetyBuffer: 0 },
  };
  await store.collection('promotions').insertOne({ _id: ID, ...bundle });
  const cart = { items: [], coupons: [] };
  const runtime = await loadPromotionRuntime(store, { catalog: cat, cart });
  const result = await contextualPromotions(runtime.catalogSnapshot, cart, runtime,
    validatePromotionInput({ query: 'Granite ascent' }), {
      namespace: '28538-wkndcommerce-stage', fetchImpl: jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')])),
    });
  expect(result).toHaveLength(1);
  expect(result[0].kind).toBe('BUNDLE');
  expect(result[0].products.map((p) => [p.sku, p.quantity])).toEqual(components.map((c) => [c.sku, c.quantity]));
  expect(result[0].saving).toEqual({ currency: 'AUD', value: components.reduce((sum, c) => sum + c.quantity * c.unitPriceMinor, 0) * 0.2 / 100 });
  expect(Date.parse(result[0].quote_expires_at)).toBeGreaterThan(NOW);
  const pdpFetch = jest.fn().mockResolvedValue(response(components.map((c, i) => ({
    path: `/shop/products/${cat.byVariantSku.get(c.sku).parent.urlKey}`,
    title: 'Catalog PDP', score: 0.724 - i * 0.01,
  }))));
  const pdpBundle = await contextualPromotions(runtime.catalogSnapshot, cart, runtime,
    validatePromotionInput({ query: 'Plan a climbing weekend' }), {
      namespace: '28538-wkndcommerce-stage', fetchImpl: pdpFetch,
    });
  expect(pdpBundle).toEqual(result);
  expect(cart).toEqual({ items: [], coupons: [] });
  expect(await read([bundle])).toEqual([]);
  await store.collection('inventory').updateOne({ sku: skus[0] }, { $set: { qty: 0 } });
  const outOfStock = await loadPromotionRuntime(store, { catalog: cat, cart });
  expect(await contextualPromotions(outOfStock.catalogSnapshot, cart, outOfStock,
    validatePromotionInput({ query: 'Granite ascent' }), {
      namespace: '28538-wkndcommerce-stage', fetchImpl: jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')])),
    })).toEqual([]);
  await store.collection('inventory').updateOne({ sku: skus[0] }, { $set: { qty: 100 } });
  await store.collection('prices').updateOne({ sku: skus[0] }, { $set: { regular: 999, special: null } });
  const stale = await loadPromotionRuntime(store, { catalog: cat, cart });
  expect(await contextualPromotions(stale.catalogSnapshot, cart, stale,
    validatePromotionInput({ query: 'Granite ascent' }), {
      namespace: '28538-wkndcommerce-stage', fetchImpl: jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')])),
    })).toEqual([]);
});

test('GraphQL hook is request-scoped, private reads enforce cart auth and never write carts or claims', async () => {
  await store.collection('promotions').insertOne({ _id: ID, ...promotion });
  const cart = await createCart(store);
  const saved = await store.collection('carts').findOne({ id: cart.id });
  const carts = store.collection('carts');
  const writes = ['insertOne', 'updateOne', 'replaceOne'].map((name) => jest.spyOn(carts, name));
  const query = `query($id:String){wkndOf1Promotions(query:"Vertical granite expedition",cart_id:$id){
    promotion_id revision name kind saving{value currency} quote_expires_at products{sku quantity cart_quantity product{__typename sku}}}}`;
  const fetchImpl = jest.fn().mockResolvedValue(response([hit('yosemite-rock-climbing')]));
  const deps = { store, namespace: '28538-wkndcommerce-stage', contentSearchFetchImpl: fetchImpl };
  const result = await runGraphQL({ query, variables: { id: cart.id } }, deps);
  expect(result.body.errors).toBeUndefined();
  expect(result.body.data.wkndOf1Promotions).toHaveLength(1);
  expect(result.cacheable).toBe(false);
  writes.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  expect(await store.collection('carts').findOne({ id: cart.id })).toEqual(saved);
  const guest = await runGraphQL({ query }, deps);
  expect(guest.body.errors).toBeUndefined();
  expect(guest.body.data.wkndOf1Promotions).toHaveLength(1);
  writes.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  expect(await store.collection('recovery_entitlements').find({})).toEqual([]);
  expect(await store.collection('aero_bundle_entitlements').find({})).toEqual([]);
  writes.forEach((spy) => spy.mockRestore());
  await carts.updateOne({ id: cart.id }, { $set: { customerSub: 'another-shopper' } });
  const denied = await runGraphQL({ query, variables: { id: cart.id } }, deps);
  expect(denied.body.errors).toHaveLength(1);
  const deniedMerchandising = await runGraphQL({
    query: query.replace('cart_id:$id)', 'cart_id:$id,merchandising:true)'),
    variables: { id: cart.id },
  }, deps);
  expect(deniedMerchandising.body.errors).toHaveLength(1);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await carts.updateOne({ id: cart.id }, { $set: { customerSub: null, status: 'ordered' } });
  const inactive = await runGraphQL({ query, variables: { id: cart.id } }, deps);
  expect(inactive.body.errors).toHaveLength(1);
});
