const catalog = require('./catalog');
const { CartError, computeTotals } = require('./cart');
const { inWindow } = require('./promotion-evaluation');
const { bundleOffers } = require('./bundle-offers');
const { discoverProducts, parseBudget } = require('./of1-discovery');

const LIMITS = Object.freeze({
  query: 500, history: 5, historyQuery: 500, providerQuery: 300, adventures: 10, skus: 20,
  results: 8, deadlineMs: 4000, responseBytes: 65536,
});
const ADVENTURE_PATH = /^\/(?:blog|adventures)\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/;
const PDP_PATH = /^\/shop\/products\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/;
const MIN_SCORE = 0.65;

async function boundedResponse(response) {
  if (!response.body?.getReader) return response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks).toString('utf8');
      size += value.byteLength;
      if (size > LIMITS.responseBytes) throw new Error('Oversized search response');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function validatePromotionInput(input) {
  const { query, history = [], adventure_slugs: adventures = [], product_skus: skus = [], cart_id: cartId } = input;
  const list = (value, max, valid) => Array.isArray(value) && value.length <= max && value.every(valid);
  if (typeof query !== 'string' || !query.trim() || query.length > LIMITS.query
    || !list(history, LIMITS.history, (q) => typeof q === 'string' && q.trim().length > 0 && q.length <= LIMITS.historyQuery)
    || !list(adventures, LIMITS.adventures, (s) => typeof s === 'string' && s.length <= 100 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s))
    || !list(skus, LIMITS.skus, (s) => typeof s === 'string' && /^[A-Z0-9][A-Z0-9-]{2,63}$/.test(s))
    || (cartId != null && (typeof cartId !== 'string' || !cartId || cartId.length > 128))) {
    throw new CartError('Invalid bounded OF1 promotion query or context.', 'OF1_PROMOTION_INPUT');
  }
  return { query: query.trim(), history, adventures: [...new Set(adventures)], skus: [...new Set(skus)] };
}

/** Only the Runtime-owned namespace determines the public sibling action origin. */
async function relevantContent(input, { namespace, fetchImpl = fetch }) {
  if (typeof namespace !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(namespace)) {
    throw new CartError('Content search namespace is not configured.', 'OF1_SEARCH_UNAVAILABLE');
  }
  const signal = AbortSignal.timeout(LIMITS.deadlineMs);
  const search = async (text) => {
    try {
      const response = await fetchImpl(`https://${namespace}.adobeioruntime.net/api/v1/web/commerce/content-ai/search`, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: { type: 'vector', text }, queryOptions: { pagination: { limit: LIMITS.results } } }),
      });
      if (!response.ok) throw new Error('Search dependency rejected request');
      const raw = await boundedResponse(response);
      if (Buffer.byteLength(raw) > LIMITS.responseBytes) throw new Error('Oversized search response');
      const body = JSON.parse(raw);
      if (!Array.isArray(body.results) || body.results.length > LIMITS.results
        || body.results.some((h) => !h || typeof h.path !== 'string' || h.path.length > 300
          || typeof h.title !== 'string' || !Number.isFinite(h.score) || h.score < 0 || h.score > 1)) {
        throw new Error('Invalid search response');
      }
      const best = Math.max(0, ...body.results.map((h) => h.score));
      return body.results.filter((h) => h.score >= MIN_SCORE && h.score >= best - 0.1)
        .map((h) => ({
          slug: ADVENTURE_PATH.exec(h.path)?.[1],
          urlKey: PDP_PATH.exec(h.path)?.[1],
          score: h.score,
        }))
        .filter((h) => h.slug || h.urlKey);
    } catch {
      throw new CartError('Contextual content search is unavailable.', 'OF1_SEARCH_UNAVAILABLE');
    }
  };
  const current = await search(input.query.slice(0, LIMITS.providerQuery));
  // Explicit current-query hits always win. Recent history is only a fallback for underspecified
  // follow-ups, never a reason to mix an old destination into a new confident result.
  if (current.length || !input.history.length) return current;
  const context = input.history.slice(-2).reverse().join(' | ');
  const remaining = LIMITS.providerQuery - input.query.length - 3;
  if (remaining < 3) return current;
  return (await search(`${input.query} | ${context.slice(0, remaining)}`))
    .filter((h) => h.score >= 0.75).map((h) => ({ ...h, score: h.score * 0.8 }));
}

function parentFor(cat, sku) {
  return cat.byVariantSku.get(sku)?.parent || cat.bySku.get(sku);
}

function availableProduct(cat, sku, maxPrice, requiredQuantity = 1) {
  const parent = parentFor(cat, sku);
  if (!parent || parent.status === 'disabled') return null;
  const hit = cat.byVariantSku.get(sku);
  const candidates = hit ? [hit.variant] : parent.type === 'simple' ? [{ sku }] : parent.variants || [];
  const permitted = candidates.filter((v) => {
    const price = cat.priceBySku.get(v.sku) || cat.priceBySku.get(parent.sku);
    const final = catalog.priceFor(cat, v.sku, parent.sku).final;
    const quantity = catalog.stockFor(cat, v.sku).qty;
    return v.status !== 'disabled' && price && (!price.currency || price.currency === 'AUD')
      && Number.isFinite(price.regular) && price.regular > 0
      && Number.isFinite(final) && final > 0 && Number.isFinite(quantity) && quantity >= requiredQuantity;
  });
  if (!permitted.length) return null;
  if (maxPrice != null && permitted.some((v) => catalog.priceFor(cat, v.sku, parent.sku).final > maxPrice)) return null;
  // Parent merchandising retains author options but does not select or price an invented variant.
  if (!hit && parent.type !== 'simple') return catalog.toProductView(cat, { ...parent, variants: permitted });
  return catalog.viewForSku(cat, sku);
}

async function contextualPromotions(cat, cart, runtime, input, searchOptions) {
  const merchandising = searchOptions.merchandising === true;
  const discovery = discoverProducts(cat, { query: input.query, history: input.history });
  const explicitBudget = parseBudget(input.query);
  // Planning routing intentionally skips product discovery; promotions still honor explicit budgets.
  const maxPrice = discovery.maxPrice ?? explicitBudget.maxPrice;
  if (explicitBudget.invalid) return [];
  const hits = await relevantContent(input, searchOptions);
  const relevance = (sku) => {
    const parent = parentFor(cat, sku);
    const tags = parent?.tags || [];
    const semantic = Math.max(0, ...hits.filter((h) => (
      (h.slug && tags.includes(h.slug))
      || (parent && h.urlKey && cat.byUrlKey.get(h.urlKey)?.sku === parent.sku)
    )).map((h) => h.score));
    // Browser context can reinforce real catalog relevance, but cannot manufacture a match/grant.
    if (!semantic) return 0;
    const adventure = input.adventures.some((s) => tags.includes(s)) ? 0.05 : 0;
    const overlap = input.skus.some((s) => s === sku || parentFor(cat, s)?.sku === parentFor(cat, sku)?.sku) ? 0.05 : 0;
    return semantic + adventure + overlap;
  };
  const relevant = runtime.definitions.filter((p) => p.enabled && p.mode === 'automatic'
    && ['skus', 'bundle'].includes(p.target.kind) && inWindow(p, runtime.nowMs)
    && (merchandising || runtime.trust(p).ok));
  const ranked = [];
  for (const p of relevant) {
    const skus = p.target.kind === 'bundle' ? p.target.components.map((c) => c.sku) : [...new Set(p.target.values)];
    const scores = skus.map(relevance);
    if (!scores.some((s) => s > 0)) continue;
    if (!Number.isSafeInteger(p.revision) || p.revision < 1) continue;
    let products;
    let saving = null;
    let quoteExpiresAt = null;
    const productFor = (sku, quantity = 1) => ({
      sku, quantity,
      cart_quantity: cart.items.filter((i) => i.sku === sku
        || (p.target.kind === 'skus' && i.parentSku === sku)).reduce((n, i) => n + i.quantity, 0),
      product: availableProduct(cat, sku, maxPrice, merchandising ? quantity : 1),
    });
    if (merchandising) {
      products = skus.map((sku, i) => productFor(sku,
        p.target.kind === 'bundle' ? p.target.components[i].quantity : 1));
    } else if (p.target.kind === 'bundle') {
      // Every required component must be grounded by an adventure association or exact catalog PDP.
      if (scores.some((s) => !s)) continue;
      const offer = bundleOffers(cat, cart, runtime, { discovery: true }).find((o) => o.promotion_id === p.id);
      if (!offer) continue;
      products = p.target.components.map((c) => productFor(c.sku, c.quantity));
      saving = offer.saving;
      quoteExpiresAt = offer.quote_expires_at;
    } else {
      if (p.minimumMerchandiseMinor != null
        && Math.round(computeTotals(cat, cart, runtime).subtotalIncl * 100) < p.minimumMerchandiseMinor) continue;
      products = skus.filter((sku) => relevance(sku)).map((sku) => productFor(sku)).filter((item) => item.product);
    }
    if (products.length < 2 || products.length > 20 || new Set(products.map((item) => item.sku)).size !== products.length
      || products.some((item) => !item.product || !Number.isSafeInteger(item.cart_quantity)
        || item.cart_quantity < 0 || item.cart_quantity > 2147483647
        || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20)) continue;
    ranked.push({
      score: scores.reduce((a, b) => a + b, 0) / scores.length,
      promotion_id: p.id, revision: p.revision, name: p.name,
      kind: p.target.kind === 'bundle' ? 'BUNDLE' : 'SKU_GROUP',
      quote_expires_at: quoteExpiresAt, saving, max_price: maxPrice, products,
    });
  }
  return ranked.sort((a, b) => b.score - a.score || a.promotion_id.localeCompare(b.promotion_id))
    .slice(0, 1).map(({ score: _score, ...promotion }) => promotion);
}

module.exports = {
  LIMITS, validatePromotionInput, relevantContent, relevantAdventures: relevantContent, contextualPromotions,
};
