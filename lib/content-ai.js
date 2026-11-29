/**
 * Request builders and response shaping for the AEM Content AI (stable) search API.
 */
const { XMLParser, XMLBuilder, XMLValidator } = require('fast-xml-parser');

const MAX_QUERY = 300;
const MAX_LIMIT = 20;
// Crawled infrastructure pages (OF1 knowledge/config, fragments, drafts, nav) are not search results.
const INTERNAL_ROOTS = [
  '/of1/config', '/of1/knowledge', '/fragments', '/drafts', '/tools', '/nav', '/footer', '/placeholders',
  '/templates', '/promotions',
];
const INTERNAL_PATH = new RegExp(`^(?:${INTERNAL_ROOTS.join('|')})(?:/|$)`);
const NO_ANSWER = /^\s*(no relevant information found\.?|i am designed to prioriti[sz]e user safety)/i;

function editorialSitemap(xml, siteOrigin) {
  if (XMLValidator.validate(xml) !== true) throw new Error('Invalid upstream sitemap XML');
  const data = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false }).parse(xml);
  if (!data.urlset) throw new Error('Expected an upstream URL sitemap');
  const entries = data.urlset.url ? [].concat(data.urlset.url) : [];
  const origin = new URL(siteOrigin).origin;
  const urls = entries.flatMap((entry) => {
    if (typeof entry.loc !== 'string') throw new Error('Sitemap location is missing');
    const url = new URL(entry.loc);
    if (url.origin !== origin || !url.pathname.startsWith('/blog/') || url.pathname.endsWith('/')) return [];
    url.pathname = `${url.pathname.replace(/(?:\.plain)?\.html$/, '')}.plain.html`;
    return [{ loc: url.href, ...(entry.lastmod ? { lastmod: entry.lastmod } : {}) }];
  });
  return new XMLBuilder({ ignoreAttributes: false }).build({
    urlset: { '@_xmlns': 'http://www.sitemaps.org/schemas/sitemap/0.9', url: urls },
  });
}

function searchBody(input = {}, source, siteOrigin = 'https://wknd-adventures.run.place') {
  const text = String(input.query?.text ?? input.query ?? '').slice(0, MAX_QUERY).trim();
  if (!text || !['all', 'editorial'].includes(input.scope || 'all')) return null;
  const type = ['vector', 'fulltext', 'hybrid'].includes(input.query?.type) ? input.query.type : 'vector';
  const limit = Math.min(Number(input.queryOptions?.pagination?.limit) || 8, MAX_LIMIT);
  const cursor = input.queryOptions?.pagination?.cursor;
  let query = { type, text, options: {} };
  if (input.scope === 'editorial') {
    const origin = new URL(siteOrigin).origin;
    const roots = ['/shop', ...INTERNAL_ROOTS];
    query = {
      type: 'composite',
      operator: 'AND',
      queries: [
        query,
        {
          type: 'filter',
          options: { lexicalSpaceSelection: { space: 'fulltext' } },
          filter: {
            filterComponent: {
              type: 'FilterGroup',
              operator: 'NOT',
              filters: [{
                type: 'FilterGroup',
                operator: 'OR',
                filters: [
                  { type: 'InFilter', field: 'source', values: roots.map((root) => `${origin}${root}`) },
                  ...roots.map((root) => ({
                    type: 'PrefixFilter', field: 'source', value: `${origin}${root}/`,
                  })),
                ],
              }],
            },
          },
        },
      ],
    };
  }
  return {
    contentSource: { name: source },
    query,
    queryOptions: { pagination: { limit, ...(cursor ? { cursor: String(cursor).slice(0, 500) } : {}) } },
  };
}

function genBody(input = {}, source) {
  const query = String(input.query ?? '').slice(0, MAX_QUERY * 4).trim();
  return query.length >= 3 ? { query, contentSource: { name: source } } : null;
}

function sitePath(url, siteOrigin) {
  try {
    const u = new URL(url, siteOrigin || 'https://wknd-adventures.run.place');
    if (siteOrigin && u.origin !== new URL(siteOrigin).origin) return null;
    return `${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

function snippet(text = '', max = 220) {
  const body = String(text)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^#/.test(l) && l.length > 40)
    .join(' ');
  return body.length > max ? `${body.slice(0, max).replace(/\s+\S*$/, '')}…` : body;
}

function toHit(raw = {}, siteOrigin) {
  const data = raw.data || raw;
  const meta = data.metadata || {};
  const url = meta.canonical_url || meta.meta?.url || meta.url || meta.source || data.source;
  if (typeof url !== 'string' || !url.trim()) return null;
  const path = sitePath(url, siteOrigin)?.replace(/\.plain\.html(?=\?|$)/, '');
  if (!path || INTERNAL_PATH.test(path)) return null;
  const image = meta.meta?.image ? sitePath(meta.meta.image, siteOrigin) : null;
  const headings = meta.structured?.headings?.nodes;
  const title = meta.title || (Array.isArray(headings) && headings.find((heading) => heading.level === 1)?.text) || '';
  return {
    id: raw.id,
    score: typeof raw.score === 'number' ? Math.round(raw.score * 1000) / 1000 : undefined,
    path,
    title: String(title).replace(/\s+[—|-]\s+WKND Adventures$/, ''),
    description: meta.description || '',
    section: meta.structured?.headings?.context?.replace(/^Section:\s*/, '') || '',
    image,
    snippet: snippet(data.text),
  };
}

// Content AI returns one hit per chunk; keep the best-scoring chunk per page.
function dedupeByPath(hits) {
  const seen = new Map();
  hits.filter(Boolean).forEach((h) => {
    if (!seen.has(h.path) || (h.score ?? 0) > (seen.get(h.path).score ?? 0)) seen.set(h.path, h);
  });
  return [...seen.values()];
}

function toSearchResponse(json = {}, siteOrigin) {
  const results = dedupeByPath((json.results || []).map((r) => toHit(r, siteOrigin)));
  return { totalResults: json.totalResults ?? results.length, cursor: json.cursor || null, results };
}

function toGenResponse(json = {}, siteOrigin) {
  const answer = String(json.result || '').trim();
  const hits = dedupeByPath((json.hits || []).map((r) => toHit(r, siteOrigin)));
  return {
    query: json.query,
    grounded: Boolean(answer) && !NO_ANSWER.test(answer) && hits.length > 0,
    answer,
    hits,
  };
}

module.exports = {
  searchBody, genBody, toSearchResponse, toGenResponse, toHit, snippet, editorialSitemap,
};
