import { describe, expect, it } from 'vitest';
import { extractRecipeContentFromHtml } from '../src/server/services/scraper.js';

describe('Recipe HTML scraper', () => {
  it('extracts JSON-LD Recipe nested inside @graph', () => {
    const html = `
      <html>
        <head>
          <title>Best Pasta</title>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@graph": [
                { "@type": "WebPage", "name": "Blog" },
                {
                  "@type": ["Recipe"],
                  "name": "Spaghetti Carbonara",
                  "recipeYield": "4 Portionen",
                  "recipeIngredient": ["400 g Spaghetti", "150 g Guanciale", "4 Eier"]
                }
              ]
            }
          </script>
        </head>
        <body><p>Long story about Italy...</p></body>
      </html>
    `;

    const result = extractRecipeContentFromHtml(html, 'https://example.com/carbonara');
    expect(result.extractionMethod).toBe('json-ld');
    expect(result.pageTitle).toBe('Spaghetti Carbonara');
    expect(result.content).toContain('Spaghetti Carbonara');
    expect(result.content).toContain('150 g Guanciale');
  });

  it('falls back to clean HTML text and preserves lowercase "s" characters', () => {
    const html = `
      <html>
        <head><title>Salat Rezept</title></head>
        <body>
          <nav>Menu items</nav>
          <main>
            <h1>Frischer Sommersalat</h1>
            <p>200 g Kirschtomaten,   1 Salatgurke,   Salz und Pfeffer.</p>
          </main>
          <script>console.log('ignored')</script>
        </body>
      </html>
    `;

    const result = extractRecipeContentFromHtml(html, 'https://example.com/salat');
    expect(result.extractionMethod).toBe('html-text');
    // Regression check for the legacy `/s+/g` bug that stripped every lowercase 's'!
    expect(result.content).toContain('Frischer Sommersalat');
    expect(result.content).toContain('Kirschtomaten');
    expect(result.content).not.toContain('Menu items');
    expect(result.content).not.toContain('ignored');
  });
});
