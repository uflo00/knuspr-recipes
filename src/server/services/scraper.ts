import * as cheerio from 'cheerio';
import { assertSafePublicUrl, type DnsResolver } from '../lib/ssrf.js';

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB

const SCRAPER_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export interface ScrapedRecipe {
  sourceUrl: string;
  extractionMethod: 'json-ld' | 'html-text';
  pageTitle: string | null;
  content: string;
}

function isRecipeNode(node: unknown): node is Record<string, unknown> {
  if (!node || typeof node !== 'object') return false;
  const typeVal = (node as Record<string, unknown>)['@type'];
  if (typeof typeVal === 'string') {
    return typeVal.toLowerCase() === 'recipe';
  }
  if (Array.isArray(typeVal)) {
    return typeVal.some((t) => typeof t === 'string' && t.toLowerCase() === 'recipe');
  }
  return false;
}

function findRecipeInJsonLd(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object') return null;

  if (Array.isArray(data)) {
    for (const item of data) {
      const found = findRecipeInJsonLd(item);
      if (found) return found;
    }
    return null;
  }

  if (isRecipeNode(data)) {
    return data;
  }

  const record = data as Record<string, unknown>;
  if (Array.isArray(record['@graph'])) {
    const found = findRecipeInJsonLd(record['@graph']);
    if (found) return found;
  }

  for (const val of Object.values(record)) {
    if (val && typeof val === 'object') {
      const found = findRecipeInJsonLd(val);
      if (found) return found;
    }
  }

  return null;
}

/**
 * Extracts structured Recipe JSON-LD if available, or clean body text otherwise.
 */
export function extractRecipeContentFromHtml(html: string, sourceUrl: string): ScrapedRecipe {
  const $ = cheerio.load(html);
  const pageTitle = $('title').first().text().trim() || null;

  const ldScripts = $('script[type="application/ld+json"]');
  for (let i = 0; i < ldScripts.length; i++) {
    const rawJson = $(ldScripts[i]).text().trim();
    if (!rawJson) continue;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      const recipeNode = findRecipeInJsonLd(parsed);
      if (recipeNode) {
        // Keep only the fields relevant to recipe title, servings, and ingredients
        const compactRecipe = {
          name: recipeNode.name ?? pageTitle,
          recipeYield: recipeNode.recipeYield,
          recipeIngredient: recipeNode.recipeIngredient,
          ingredients: recipeNode.ingredients,
          description: recipeNode.description,
        };
        return {
          sourceUrl,
          extractionMethod: 'json-ld',
          pageTitle: typeof recipeNode.name === 'string' ? recipeNode.name : pageTitle,
          content: JSON.stringify(compactRecipe),
        };
      }
    } catch {
      // Malformed JSON-LD block — skip and try the next one
    }
  }

  // Fallback: remove boilerplate elements and collapse whitespace cleanly
  $('script, style, nav, header, footer, svg, noscript, iframe, aside').remove();
  const bodyText = ($('main').text() || $('article').text() || $('body').text() || '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    sourceUrl,
    extractionMethod: 'html-text',
    pageTitle,
    content: bodyText.slice(0, 30_000),
  };
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error('Recipe page is too large to process.');
  }

  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new Error('Recipe page exceeded the 2 MB size limit.');
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks).toString('utf8');
}

export interface ScrapeOptions {
  fetchImpl?: typeof fetch;
  resolveDns?: DnsResolver;
}

/**
 * Fetches a public recipe URL safely (SSRF-guarded, redirect-validated, timeout & size capped)
 * and extracts JSON-LD Recipe data or cleaned text.
 */
export async function scrapeRecipeUrl(
  rawUrl: string,
  options: ScrapeOptions = {}
): Promise<ScrapedRecipe> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let currentUrl = await assertSafePublicUrl(rawUrl, options.resolveDns);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetchImpl(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': SCRAPER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
        },
      });
    } finally {
      clearTimeout(timeout);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('Recipe site returned an empty redirect.');
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Too many redirects while fetching the recipe URL.');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = await assertSafePublicUrl(nextUrl, options.resolveDns);
      continue;
    }

    if (!response.ok) {
      throw new Error(`Could not load recipe page (HTTP ${response.status}).`);
    }

    const html = await readResponseWithLimit(response, MAX_RESPONSE_BYTES);
    return extractRecipeContentFromHtml(html, currentUrl.toString());
  }

  throw new Error('Failed to fetch recipe URL.');
}
