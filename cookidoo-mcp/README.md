# Thermomix TM7 & Cookidoo Remote MCP Server (Gemini OAuth 2.1 + DCR)

A standalone, Cloud Run–ready **Remote MCP Server (OAuth 2.1 + PKCE + Dynamic Client Registration)** for Thermomix TM7 & Cookidoo, built by reusing and extending [`alexandrepa/mcp-cookidoo`](https://github.com/alexandrepa/mcp-cookidoo) (MIT) on [`cookidoo-api 0.19`](https://github.com/miaucl/cookidoo-api) and FastMCP 4.

## What Was Reused & Extended

- **Reused from `alexandrepa/mcp-cookidoo`:** Strict Pydantic schemas for all 8 Thermomix modes (`manual`, `dough`, `browning`, `steaming`, `turbo`, `rice_cooker`, `warm_up`, `blend`), UTF-16 Guided Cooking annotation conversion (`guided.py`), and `cookidoo-api 0.19` search/custom-recipe handling.
- **Added for TM7 + Germany + Knuspr + Gemini:**
  - **Stateless OAuth 2.1 + PKCE S256 + DCR gateway (`web.py`, `oauth_crypto.py`):** Sign in with your Cookidoo account on the Gemini consent screen; your password is used once and discarded, and the resulting Cookidoo OAuth tokens are sealed with AES-256-GCM inside the MCP Bearer/Refresh tokens (zero database, scale-to-zero friendly, automatic Cookidoo token refresh on OAuth token refresh).
  - **German (`de-DE`) Guided Cooking localization & TM7 default** (`Stufe`, `Sanftrührstufe`, `Linkslauf`, `Anbraten`, `Teigmodus`, `Dampfgaren`, `Reiskocher`, etc.).
  - **Shopping list & My Week tools** (`get_shopping_list`, `add_to_shopping_list`, `get_meal_plan`, `schedule_recipe`, `remove_from_meal_plan`, `delete_custom_recipe`) so Gemini can pull ingredients from Cookidoo straight into your Knuspr cart and schedule new TM7 recipes onto Today / My Week.

## Available MCP Tools (13)

| Tool | Purpose |
| :--- | :--- |
| `search_recipes` | Search the Cookidoo catalogue by query, ingredients, and max total time |
| `get_recipe_details` | Read full ingredients, steps, times, and utensils of a catalogue recipe |
| `list_custom_recipes` | List your "Meine Kreationen" / Created Recipes |
| `get_custom_recipe` | Fetch a custom recipe as editable JSON (preserving TM7 Guided Cooking steps) |
| `generate_recipe_structure` | Validate a structured TM7 Guided Cooking recipe draft before upload |
| `upload_custom_recipe` | Create a new custom recipe (syncs directly to your TM7) |
| `update_custom_recipe` | Update an existing custom recipe |
| `delete_custom_recipe` | Delete a custom recipe |
| `get_shopping_list` | Read your Cookidoo shopping list (hand off directly to Knuspr MCP) |
| `add_to_shopping_list` | Add catalogue/custom recipes or extra items to your Cookidoo shopping list |
| `get_meal_plan` | Read Cookidoo "Meine Woche" / My Week meal plan |
| `schedule_recipe` | Schedule catalogue or custom recipes onto Today / My Week (shows up on TM7) |
| `remove_from_meal_plan` | Remove a planned recipe from a date |

## Deploying to Google Cloud Run (Separate Service)

```bash
# 1. Create a dedicated session secret once
openssl rand -hex 32 | gcloud secrets create cookidoo-session-secret --data-file=-

# 2. Deploy as its own Cloud Run service in europe-west3
gcloud run deploy cookidoo-mcp \
  --source ./cookidoo-mcp \
  --region europe-west3 \
  --allow-unauthenticated \
  --set-env-vars "NODE_ENV=production,COOKIDOO_COUNTRY=de,COOKIDOO_LANGUAGE=de-DE,COOKIDOO_DEVICE=TM7" \
  --set-secrets "SESSION_SECRET=cookidoo-session-secret:latest"
```

## Connecting to Gemini

1. Open [gemini.google.com](https://gemini.google.com) → **Settings → Connected Apps → Custom apps → Add a custom app**.
2. Enter your deployed URL (no trailing slash):
   ```text
   https://<your-cookidoo-mcp-service>.run.app/mcp
   ```
3. Leave Client ID / Secret blank (DCR handles registration automatically) and sign in with your **Cookidoo** account.
4. Combine with your **Knuspr** connector in any Gemini chat!

## Local Verification

```bash
cd cookidoo-mcp
uv run pytest
uv run ruff check .
```
