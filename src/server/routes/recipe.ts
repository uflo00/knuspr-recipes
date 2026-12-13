import { Hono } from 'hono';
import type { ServerConfig } from '../config.js';
import { RecipeParseRequestSchema } from '../schemas.js';
import { SsrfError } from '../lib/ssrf.js';
import { scrapeRecipeUrl } from '../services/scraper.js';
import { extractRecipeWithGemini } from '../services/gemini.js';

export interface RecipeRouteDeps {
  scrapeUrl?: typeof scrapeRecipeUrl;
  extractRecipe?: typeof extractRecipeWithGemini;
}

const URL_ONLY_REGEX = /^https?:\/\/\S+$/i;
const EMBEDDED_URL_REGEX = /(https?:\/\/[^\s]+)/i;

function resolveUrlFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (URL_ONLY_REGEX.test(trimmed)) return trimmed;
  // Share targets (e.g. Cookidoo mobile app) often prepend title text before the URL
  if (trimmed.length < 300) {
    const match = trimmed.match(EMBEDDED_URL_REGEX);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function createRecipeRoutes(config: ServerConfig, deps: RecipeRouteDeps = {}): Hono {
  const router = new Hono();
  const scrape = deps.scrapeUrl ?? scrapeRecipeUrl;
  const extract = deps.extractRecipe ?? extractRecipeWithGemini;

  router.post('/api/recipe/parse', async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => null);
    const parsed = RecipeParseRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message || 'Invalid recipe request.' },
        400
      );
    }

    // Prefer user-supplied BYOK header if explicitly provided, else server GEMINI_API_KEY
    const clientGeminiKey = c.req.header('x-gemini-api-key')?.trim() || null;
    const apiKey = clientGeminiKey || config.geminiApiKey;
    if (!apiKey) {
      return c.json(
        {
          error:
            'No Gemini API key configured. Add GEMINI_API_KEY on the server or enter your key in Settings.',
          code: 'MISSING_GEMINI_KEY',
        },
        400
      );
    }

    const { input, imageBase64, imageMimeType } = parsed.data;
    let textContent = input?.trim() || '';
    let sourceUrl: string | null = null;
    let fallbackTitle: string | null = null;

    if (textContent) {
      const detectedUrl = resolveUrlFromInput(textContent);
      if (detectedUrl) {
        try {
          const scraped = await scrape(detectedUrl);
          sourceUrl = scraped.sourceUrl;
          fallbackTitle = scraped.pageTitle;
          textContent =
            scraped.extractionMethod === 'json-ld'
              ? `Recipe JSON-LD:\n${scraped.content}`
              : scraped.content;
        } catch (err) {
          if (err instanceof SsrfError) {
            return c.json({ error: err.message }, 400);
          }
          const msg = err instanceof Error ? err.message : 'Failed to fetch recipe URL.';
          return c.json(
            {
              error: `Could not fetch recipe from URL (${msg}). Try copying and pasting the ingredients directly.`,
            },
            502
          );
        }
      }
    }

    try {
      const recipe = await extract({
        apiKey,
        model: config.geminiModel,
        textContent: textContent || undefined,
        imageBase64,
        imageMimeType,
        sourceUrl,
        fallbackTitle,
      });

      return c.json(recipe);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to analyze recipe.';
      console.error('[recipe/parse] Gemini extraction failed:', message);
      return c.json(
        { error: `Recipe extraction failed: ${message}` },
        502
      );
    }
  });

  return router;
}
