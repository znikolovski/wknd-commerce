const {
  searchBody, genBody, toSearchResponse, toGenResponse, editorialSitemap,
} = require('../lib/content-ai');

const ORIGIN = 'https://wknd-adventures.run.place';
const hit = (id, path, score, extra = {}) => ({
  id,
  score,
  data: {
    text: `Title\n\n# Heading\n\n${'Plan your first trek with honest numbers and a realistic daily distance. '.repeat(3)}[Browse](https://x)`,
    metadata: {
      canonical_url: `${ORIGIN}${path}`,
      title: `Page ${id} — WKND Adventures`,
      description: `Description ${id}`,
      structured: { headings: { context: 'Section: Plan your first trek' } },
      meta: { image: `${ORIGIN}/media_abc.avif?width=1200` },
      ...extra,
    },
  },
});

describe('content-only editorial acquisition sitemap', () => {
  test('discovers all published article topics without static seeds or query-specific mappings', () => {
    const xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>${ORIGIN}/blog/cycling-new-routes</loc><lastmod>2026-11-29</lastmod></url>
      <url><loc>${ORIGIN}/blog/paddling-quiet-rivers</loc></url>
      <url><loc>${ORIGIN}/shop/products/pack</loc></url>
      <url><loc>https://other.example/blog/not-ours</loc></url>
    </urlset>`;
    const output = editorialSitemap(xml, ORIGIN);
    expect(output).toContain(`${ORIGIN}/blog/cycling-new-routes.plain.html`);
    expect(output).toContain(`${ORIGIN}/blog/paddling-quiet-rivers.plain.html`);
    expect(output).toContain('<lastmod>2026-11-29</lastmod>');
    expect(output).not.toMatch(/shop|other\.example/);
    expect(() => editorialSitemap('<urlset><url>', ORIGIN)).toThrow();
    expect(() => editorialSitemap('<sitemapindex></sitemapindex>', ORIGIN)).toThrow();
  });
});

describe('content-ai request builders', () => {
  test('search pins the source, always sends options and clamps limit', () => {
    const body = searchBody({ query: { text: '  trek  ', type: 'evil' }, queryOptions: { pagination: { limit: 99, cursor: 'c' } } }, 'wknd-adventures');
    expect(body).toEqual({
      contentSource: { name: 'wknd-adventures' },
      query: { type: 'vector', text: 'trek', options: {} },
      queryOptions: { pagination: { limit: 20, cursor: 'c' } },
    });
    expect(searchBody({ query: '' }, 's')).toBeNull();
  });

  test('gensearch requires 3+ characters', () => {
    expect(genBody({ query: 'hi' }, 's')).toBeNull();
    expect(genBody({ query: 'what to pack' }, 's')).toEqual({ query: 'what to pack', contentSource: { name: 's' } });
  });

  test('editorial search excludes merchandising and infrastructure before semantic ranking', () => {
    const body = searchBody({ query: { text: 'sea kayaking' }, scope: 'editorial' }, 'wknd-adventures', ORIGIN);
    expect(body.query).toMatchObject({
      type: 'composite', operator: 'AND',
      queries: [
        { type: 'vector', text: 'sea kayaking' },
        { type: 'filter', options: { lexicalSpaceSelection: { space: 'fulltext' } } },
      ],
    });
    const excluded = body.query.queries[1].filter.filterComponent;
    expect(excluded.operator).toBe('NOT');
    const filters = excluded.filters[0].filters;
    expect(excluded.filters[0].operator).toBe('OR');
    expect(filters[0].values).toEqual(expect.arrayContaining([`${ORIGIN}/shop`, `${ORIGIN}/fragments`]));
    expect(filters).toEqual(expect.arrayContaining([
      { type: 'PrefixFilter', field: 'source', value: `${ORIGIN}/shop/` },
      { type: 'PrefixFilter', field: 'source', value: `${ORIGIN}/of1/knowledge/` },
    ]));
    expect(searchBody({ query: 'trek', scope: 'unrestricted-custom-filter' }, 's')).toBeNull();
  });
});

describe('content-ai response shaping', () => {
  test('search hits are compacted, site-relative and deduped per page', () => {
    const out = toSearchResponse({
      totalResults: 3,
      cursor: 'next',
      results: [hit('a', '/multi-day-trekking', 0.5), hit('b', '/multi-day-trekking', 0.8), hit('c', '/gear', 0.6), hit('d', 'https://evil.example/x', 0.9), hit('e', '/of1/knowledge/auto-blog-1', 0.95), hit('f', '/of1/config/knowledge', 0.9)],
    }, ORIGIN);
    expect(out.cursor).toBe('next');
    expect(out.results.map((r) => r.path)).toEqual(['/multi-day-trekking', '/gear']);
    expect(out.results[0]).toMatchObject({
      id: 'b', title: 'Page b', section: 'Plan your first trek', image: '/media_abc.avif?width=1200',
    });
    expect(out.results[0].snippet).toMatch(/^Plan your first trek/);
    expect(out.results[0].snippet.length).toBeLessThanOrEqual(221);
    expect(JSON.stringify(out)).not.toMatch(/structured|canonical_url/);
  });

  test('ungrounded generative answers are flagged', () => {
    expect(toGenResponse({ query: 'q', result: 'No relevant information found.', hits: [] }, ORIGIN).grounded).toBe(false);
    expect(toGenResponse({ query: 'q', result: 'I am designed to prioritize user safety, privacy…', hits: [] }, ORIGIN).grounded).toBe(false);
    const ok = toGenResponse({ query: 'q', result: 'Plan 10–15 km a day.', hits: [hit('a', '/multi-day-trekking', 0.7)] }, ORIGIN);
    expect(ok).toMatchObject({ grounded: true, answer: 'Plan 10–15 km a day.' });
    expect(ok.hits[0].path).toBe('/multi-day-trekking');
  });

  test('native generation citations use metadata.url and require a valid supporting source', () => {
    const out = toGenResponse({
      query: 'sea kayaking', result: 'Read the published paddling guide.',
      hits: [{ id: 'native', metadata: { url: `${ORIGIN}/blog/kayaking-norway` } }],
    }, ORIGIN);
    expect(out.grounded).toBe(true);
    expect(out.hits).toEqual([expect.objectContaining({ path: '/blog/kayaking-norway' })]);
    expect(toGenResponse({ result: 'An unsupported answer.', hits: [{ id: 'missing-url' }] }, ORIGIN))
      .toMatchObject({ grounded: false, hits: [] });
    expect(toSearchResponse({ results: [{ id: 'missing-url' }] }, ORIGIN).results).toEqual([]);
  });

  test('content-only acquisition hits link to and dedupe with canonical authored pages', () => {
    const out = toSearchResponse({
      results: [hit('canonical', '/blog/quiet-rivers', 0.6), hit('content-only', '/blog/quiet-rivers.plain.html', 0.8, {
        title: '',
        structured: { headings: { nodes: [{ level: 2, text: 'A section' }, { level: 1, text: 'Quiet Rivers: New Routes' }] } },
      })],
    }, ORIGIN);
    expect(out.results).toEqual([expect.objectContaining({ id: 'content-only', path: '/blog/quiet-rivers', title: 'Quiet Rivers: New Routes' })]);
    expect(toGenResponse({
      result: 'Read the river guide.',
      hits: [{ metadata: { url: `${ORIGIN}/blog/quiet-rivers.plain.html` } }],
    }, ORIGIN).hits[0].path).toBe('/blog/quiet-rivers');
  });
});

describe('CORS origin matching', () => {
  const { corsHeaders } = require('../lib/http');
  const params = { ALLOWED_ORIGINS: 'https://wknd-adventures.run.place,https://*--masterclass-demo--znikolovski.aem.page' };
  test('allows branch previews by wildcard and rejects others', () => {
    expect(corsHeaders(params, 'https://shop-storefront--masterclass-demo--znikolovski.aem.page')['Access-Control-Allow-Origin'])
      .toBe('https://shop-storefront--masterclass-demo--znikolovski.aem.page');
    expect(corsHeaders(params, 'https://evil.example')['Access-Control-Allow-Origin']).toBe('https://wknd-adventures.run.place');
    expect(corsHeaders(params, 'https://x.y--masterclass-demo--znikolovski.aem.page')['Access-Control-Allow-Origin']).toBe('https://wknd-adventures.run.place');
  });
});
