# Knuspr Recipe Shopper & Gemini MCP Connector

A mobile-first PWA (with Web Share Target support) **and** a Gemini-compatible **Remote MCP Server (OAuth 2.1 + PKCE + Dynamic Client Registration)** running in a single Google Cloud Run container.

## Why a Custom MCP Gateway?

Knuspr's official MCP server (`https://mcp.knuspr.de/mcp`) restricts Dynamic Client Registration on `identity.knuspr.de` to a hardcoded allowlist of redirect URIs and rejects Google's `oauth-redirect*.googleusercontent.com` callbacks. This Cloud Run service solves that by exposing a standards-compliant OAuth 2.1 + Streamable HTTP MCP server at `/mcp` that wraps Knuspr's API cleanly.

## Architecture

- **Backend**: TypeScript + [Hono](https://hono.dev/) on Node.js 22 (`@hono/node-server`), packaged as a single Cloud Run container.
  - **Remote MCP Server (`POST /mcp`)** (`src/server/routes/mcp.ts`): Streamable HTTP transport (`@modelcontextprotocol/sdk`) with 7 annotated tools (`search_products`, `search_ingredients_batch`, `get_cart`, `add_to_cart`, `update_cart_item`, `remove_from_cart`, `scrape_recipe_url`).
  - **Stateless OAuth 2.1 + PKCE S256 + DCR** (`src/server/routes/oauth.ts`, `src/server/lib/oauthCrypto.ts`):
    - Serves `/.well-known/oauth-protected-resource` (root & `/mcp`) and `/.well-known/oauth-authorization-server`.
    - Accepts Dynamic Client Registration (`POST /oauth/register`) with up to 12 redirect URIs (including Google Gemini's 6 `oauth-redirect*.googleusercontent.com` URIs).
    - Seals DCR clients, auth codes, access tokens, and 90-day refresh tokens with **AES-256-GCM** using `SESSION_SECRET` — zero database required and fully compatible with Cloud Run scale-to-zero.
    - Knuspr passwords are used once at sign-in and immediately discarded.
  - **Server-side recipe scraping & Gemini extraction** (`src/server/services/scraper.ts`, `src/server/services/gemini.ts`): SSRF-guarded URL fetcher + `@google/genai` Structured Outputs (`gemini-2.5-flash`) supporting URLs, pasted text, and cookbook photos.
  - **Allowlisted Knuspr REST client** (`src/server/services/knusprClient.ts`) + encrypted `HttpOnly` session cookies (`src/server/lib/session.ts`).
- **Frontend**: React 19 + TypeScript + Vite + Tailwind CSS v4 (`src/client/`).

## Local Development

```bash
cp .env.example .env
npm install
npm run dev
```

- Web App (Vite): `http://localhost:5173`
- API + MCP + OAuth (Hono): `http://localhost:8080`
- Test MCP locally with MCP Inspector: `npx @modelcontextprotocol/inspector` → Streamable HTTP → `http://localhost:8080/mcp`

## Deploying to Google Cloud Run

Deploy in `europe-west3` (Frankfurt) for lowest latency to `knuspr.de`:

```bash
# 1. Create secrets once (SESSION_SECRET is required so OAuth tokens survive restarts)
printf '%s' "$GEMINI_API_KEY" | gcloud secrets create knuspr-gemini-api-key --data-file=-
openssl rand -hex 32 | gcloud secrets create knuspr-session-secret --data-file=-

# 2. Build and deploy from source
gcloud run deploy knuspr-recipes \
  --source . \
  --region europe-west3 \
  --allow-unauthenticated \
  --set-env-vars "NODE_ENV=production,GEMINI_MODEL=gemini-2.5-flash" \
  --set-secrets "GEMINI_API_KEY=knuspr-gemini-api-key:latest,SESSION_SECRET=knuspr-session-secret:latest"
```

## Connecting to the Gemini App (Consumer)

1. Open [gemini.google.com](https://gemini.google.com) on desktop (personal Google account with **Keep Activity** enabled; if *Custom apps* isn't visible yet in your region, enable **Gemini Apps Developer Mode** at `gemini.google.com/devmode`).
2. Go to **Settings → Connected Apps → Custom apps → Add a custom app** (or **Customize → Connectors → + Custom**).
3. Enter your deployed MCP URL (no trailing slash):
   ```text
   https://<your-cloud-run-service>.run.app/mcp
   ```
4. Leave Client ID / Client Secret blank (Dynamic Client Registration handles it automatically) and click **Next**.
5. Sign in with your **Knuspr.de** account on the consent screen and pick your delivery city.
6. In any Gemini chat, type `@` and select your Knuspr connector — e.g. *"Find Bio Eier and Staudensellerie on Knuspr and add them to my cart"* or paste a Cookidoo recipe URL!

## Verification

```bash
npm run typecheck
npm test
npm run build
```

## Companion: Thermomix TM7 & Cookidoo Remote MCP (`cookidoo-mcp/`)

This repository also includes a standalone, separately deployed **Thermomix TM7 & Cookidoo Remote MCP Server** in [`cookidoo-mcp/`](./cookidoo-mcp/README.md) (built on [`alexandrepa/mcp-cookidoo`](https://github.com/alexandrepa/mcp-cookidoo) and `cookidoo-api 0.19` with its own OAuth 2.1 + PKCE + DCR gateway). Connect both MCP URLs in Gemini so you can create TM7 Guided Cooking recipes, schedule them on My Week, and send Cookidoo ingredients straight to your Knuspr cart.

