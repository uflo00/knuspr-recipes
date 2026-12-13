import { Hono } from 'hono';

export function createManifestRoutes(): Hono {
  const router = new Hono();

  router.get('/manifest.json', (c) => {
    const manifest = {
      name: 'Knuspr Recipe Shopper',
      short_name: 'Knuspr Recipes',
      description: 'Turn recipe links, text, or cookbook photos into Knuspr.de groceries.',
      start_url: '/',
      display: 'standalone',
      background_color: '#F7F8F4',
      theme_color: '#3D7A2A',
      icons: [
        {
          src: '/icon.svg',
          type: 'image/svg+xml',
          sizes: 'any',
          purpose: 'any',
        },
        {
          src: '/icon-maskable.svg',
          type: 'image/svg+xml',
          sizes: 'any',
          purpose: 'maskable',
        },
      ],
      share_target: {
        action: '/',
        method: 'GET',
        enctype: 'application/x-www-form-urlencoded',
        params: {
          title: 'title',
          text: 'text',
          url: 'url',
        },
      },
    };

    c.header('Content-Type', 'application/manifest+json; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=3600');
    return c.body(JSON.stringify(manifest));
  });

  return router;
}
