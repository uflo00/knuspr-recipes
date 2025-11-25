/**
 * Knuspr Recipe Shopper - Cloudflare Worker Backend
 * 
 * This worker serves as the backend and frontend host for the "Knuspr Recipe Shopper" PWA.
 * It acts as a proxy to the Knuspr/Rohlik API, handling authentication, CORS, and 
 * request normalization to make the API accessible from a browser-based app.
 * 
 * Key Features:
 * - Serves the React/Vanilla JS Frontend (Single-file)
 * - Proxies requests to Knuspr APIs (User, Cart, Search)
 * - Handles "Cookie Hijacking" to bypass HttpOnly cookie restrictions
 * - Scrapes recipe URLs for ingredients
 */

// --- CONFIGURATION & CONSTANTS ---

const CONFIG = {
    // API Base URLs
    URLS: {
        KNUSPR_BASE: "https://www.knuspr.de",
        SERVICES_BASE: "https://www.knuspr.de/services",
        FRONTEND_SERVICE: "https://www.knuspr.de/services/frontend-service",
    },
    // Hardcoded Context Parameters (Required by Knuspr API)
    CONTEXT: {
        TENANT_ID: "5",      // Germany
        COMPANY_ID: "1",     // Munich
        SERVICE_ID: "5",
        LAT: "48.156",       // Elisabethstr. 52
        LNG: "11.568",
        CLIENT_ID: "knuspr-web",
        CLIENT_VERSION: "web-1.0.0",
    },
    // Headers to mimic a real browser
    HEADERS: {
        USER_AGENT: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        ORIGIN: "https://www.knuspr.de",
        REFERER: "https://www.knuspr.de/",
        SEC_CH_UA: '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        SEC_CH_UA_MOBILE: "?0",
        SEC_CH_UA_PLATFORM: '"macOS"',
        X_ORIGIN: "WEB",
        SEC_FETCH_DEST: "empty",
        SEC_FETCH_MODE: "cors",
        SEC_FETCH_SITE: "same-origin",
        PRIORITY: "u=1, i",
    }
};

function generateRohlikId() {
    return 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/[x]/g, () => (Math.random() * 16 | 0).toString(16));
}

export default {
    /**
     * Main Worker Entry Point
     * @param {Request} request - The incoming HTTP request
     * @param {Object} env - Environment variables
     * @param {Object} ctx - Execution context
     * @returns {Promise<Response>}
     */
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // 1. Manifest for PWA installation
        if (url.pathname === "/manifest.json") {
            return handleManifest();
        }

        // 2. Scraper Endpoint (for extracting recipe text)
        if (url.pathname === "/api/scrape") {
            return handleScrape(url);
        }

        // 3. API Proxy (The core logic)
        if (url.pathname.startsWith("/api/")) {
            return handleApiProxy(request, url);
        }

        // 4. Serve Frontend Application (Default)
        return handleFrontend();
    },
};

// --- ROUTE HANDLERS ---

/**
 * Generates and serves the Web App Manifest
 * Allows the app to be installed on Android/iOS
 */
function handleManifest() {
    const iconUrl = "https://play-lh.googleusercontent.com/vgTebyKxYJeQCW7iDLnw262Me5FJeYKofjuBv6USs3aBYUZ03TvAuxuJSr-M0FtOFg";

    const manifest = {
        "name": "Knuspr Recipes",
        "short_name": "Knuspr Recipes",
        "start_url": "/",
        "display": "standalone",
        "background_color": "#6bb64a",
        "theme_color": "#6bb64a",
        "icons": [{ "src": iconUrl, "type": "image/png", "sizes": "512x512" }],
        "share_target": {
            "action": "/",
            "method": "GET",
            "enctype": "application/x-www-form-urlencoded",
            "params": { "title": "title", "text": "text", "url": "url" }
        }
    };
    return new Response(JSON.stringify(manifest), {
        headers: { "Content-Type": "application/manifest+json", "Access-Control-Allow-Origin": "*" }
    });
}

/**
 * Simple proxy to fetch HTML from a given URL.
 * Used to bypass CORS when scraping recipe sites.
 */
async function handleScrape(url) {
    const targetUrl = url.searchParams.get("url");
    if (!targetUrl) return new Response("No URL provided", { status: 400 });
    try {
        const scrapeRes = await fetch(targetUrl, {
            headers: {
                "User-Agent": CONFIG.HEADERS.USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
            }
        });
        const text = await scrapeRes.text();
        return new Response(text, { headers: { "Access-Control-Allow-Origin": "*" } });
    } catch (e) { return new Response("Scrape failed", { status: 500 }); }
}

/**
 * Serves the Single-Page Application HTML
 */
function handleFrontend() {
    return new Response(APP_HTML, {
        headers: { "content-type": "text/html;charset=UTF-8" },
    });
}

/**
 * The core proxy logic for interacting with Knuspr APIs.
 * Handles:
 * - Routing to correct microservices
 * - Injecting context parameters (Location, Tenant)
 * - Swapping headers for Authentication
 * - Normalizing responses
 */
async function handleApiProxy(request, url) {
    // Handle CORS Preflight
    if (request.method === "OPTIONS") {
        return new Response(null, {
            headers: {
                "Access-Control-Allow-Origin": request.headers.get("Origin") || "*",
                "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Credentials": "true"
            },
        });
    }

    const internalPath = url.pathname.replace("/api", "");

    // 1. Determine Upstream URL
    // Most endpoints are in 'frontend-service', including login.
    let baseUrl = CONFIG.URLS.FRONTEND_SERVICE;
    const targetUrl = baseUrl + internalPath + url.search;

    // 2. Prepare Upstream Request
    const newUrl = new URL(targetUrl);

    // Inject Context Params (Required for API to return correct inventory)
    const params = newUrl.searchParams;
    if (!params.has("tenantId")) params.append("tenantId", CONFIG.CONTEXT.TENANT_ID);
    if (!params.has("serviceId")) params.append("serviceId", CONFIG.CONTEXT.SERVICE_ID);
    if (!params.has("companyId")) params.append("companyId", CONFIG.CONTEXT.COMPANY_ID);
    if (!params.has("lat")) params.append("lat", CONFIG.CONTEXT.LAT);
    if (!params.has("lng")) params.append("lng", CONFIG.CONTEXT.LNG);

    let bodyForRequest = request.body;
    let debugBody = null;

    if (internalPath.includes("login")) {
        try {
            const json = await request.json();
            debugBody = json;
            bodyForRequest = JSON.stringify(json);
        } catch (e) {
            console.error("Failed to parse login body", e);
        }
    }

    const newRequest = new Request(targetUrl, {
        method: request.method,
        headers: new Headers(request.headers),
        body: bodyForRequest,
        redirect: "manual"
    });

    // Remove Cloudflare/Proxy headers to avoid detection
    const headersToRemove = [
        "cf-connecting-ip",
        "cf-ipcountry",
        "cf-ray",
        "cf-visitor",
        "cdn-loop",
        "x-forwarded-for",
        "x-forwarded-proto"
    ];
    headersToRemove.forEach(h => newRequest.headers.delete(h));

    // 3. Inject Context & Headers

    // Set Browser Mimicry Headers
    newRequest.headers.set("Host", "www.knuspr.de");
    newRequest.headers.set("Origin", CONFIG.HEADERS.ORIGIN);
    newRequest.headers.set("Referer", CONFIG.HEADERS.REFERER);
    newRequest.headers.set("X-Tenant-Id", CONFIG.CONTEXT.TENANT_ID);
    newRequest.headers.set("X-Client-Id", CONFIG.CONTEXT.CLIENT_ID);
    newRequest.headers.set("X-Client-Version", CONFIG.CONTEXT.CLIENT_VERSION);
    newRequest.headers.set("x-origin", "WEB");
    newRequest.headers.set("X-Requested-With", "XMLHttpRequest");
    newRequest.headers.set("User-Agent", CONFIG.HEADERS.USER_AGENT);
    newRequest.headers.set("X-Gps-Coordinates", `${CONFIG.CONTEXT.LAT},${CONFIG.CONTEXT.LNG}`);

    // Enhanced Headers for Login/Auth
    newRequest.headers.set("sec-ch-ua", CONFIG.HEADERS.SEC_CH_UA);
    newRequest.headers.set("sec-ch-ua-mobile", CONFIG.HEADERS.SEC_CH_UA_MOBILE);
    newRequest.headers.set("sec-ch-ua-platform", CONFIG.HEADERS.SEC_CH_UA_PLATFORM);
    newRequest.headers.set("x-origin", CONFIG.HEADERS.X_ORIGIN);
    newRequest.headers.set("sec-fetch-dest", CONFIG.HEADERS.SEC_FETCH_DEST);
    newRequest.headers.set("sec-fetch-mode", CONFIG.HEADERS.SEC_FETCH_MODE);
    newRequest.headers.set("sec-fetch-site", CONFIG.HEADERS.SEC_FETCH_SITE);
    newRequest.headers.set("priority", CONFIG.HEADERS.PRIORITY);
    newRequest.headers.set("x-rohlikid", generateRohlikId());

    if (internalPath.includes("login")) {
        // STRICT LOGIN HEADERS (Based on User Verification)
        // The user confirmed that a simple fetch with these specific headers works.
        // We clear most mimicry headers for login to avoid pollution.

        // Fix: Request.headers is read-only, so we must delete keys manually instead of reassigning.
        [...newRequest.headers.keys()].forEach(key => newRequest.headers.delete(key));

        newRequest.headers.set("accept", "application/json, text/plain, */*");
        newRequest.headers.set("content-type", "application/json");

        // Standard Browser Headers
        newRequest.headers.set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
        newRequest.headers.set("origin", "https://www.knuspr.de");
        newRequest.headers.set("referer", "https://www.knuspr.de/benutzer/login?redirectUrl=%2Fbenutzer%2Fprofil");

        // "Sec-" Client Hints (Crucial for passing bot checks)
        newRequest.headers.set("sec-ch-ua", '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"');
        newRequest.headers.set("sec-ch-ua-mobile", "?0");
        newRequest.headers.set("sec-ch-ua-platform", '"macOS"');
        newRequest.headers.set("sec-fetch-dest", "empty");
        newRequest.headers.set("sec-fetch-mode", "cors");
        newRequest.headers.set("sec-fetch-site", "same-origin");
    }

    // Handle "Cookie Hijack" (Auth)
    // The frontend sends the cookie in 'X-Knuspr-Cookie' to avoid browser blocking.
    // We swap it into the real 'Cookie' header here.
    const customCookieHeader = request.headers.get("X-Knuspr-Cookie");
    if (customCookieHeader) {
        newRequest.headers.set("Cookie", customCookieHeader);
        newRequest.headers.delete("X-Knuspr-Cookie");
        newRequest.headers.delete("Authorization"); // Remove any default auth headers
    }

    try {
        const response = await fetch(newRequest);

        // Handle "Cookie Hijack" (Auth)
        // The frontend sends the cookie in 'X-Knuspr-Cookie' to avoid browser blocking.
        // We strip it from the request (above) and if the upstream sets cookies, we return them in the body.
        if (internalPath.includes("login") && response.headers.get('set-cookie')) {
            const cookies = response.headers.get('set-cookie');
            const newHeaders = new Headers(response.headers);
            newHeaders.delete('set-cookie'); // Don't try to set on browser
            newHeaders.delete('content-encoding'); // We are decoding it

            const body = await response.json();
            body.hijacked_cookie = cookies;

            // DEBUG: Add full request info to response header
            const debugHeaders = {};
            newRequest.headers.forEach((v, k) => debugHeaders[k] = v);
            let debugBodyStr = bodyForRequest;
            if (typeof bodyForRequest !== 'string') {
                debugBodyStr = bodyForRequest ? "[Stream/Object]" : "null";
            }
            const debugString = `fetch("${newRequest.url}", { method: "${newRequest.method}", headers: ${JSON.stringify(debugHeaders)}, body: ${debugBodyStr} }).then(async res => console.log(res.status, await res.text()))`;
            newHeaders.set("x-debug-fetch", debugString);

            return new Response(JSON.stringify(body), {
                status: response.status,
                headers: newHeaders
            });
        }

        // 3. Process Response
        const newHeaders = new Headers(response.headers);
        newHeaders.set("Access-Control-Allow-Origin", request.headers.get("Origin") || "*");
        newHeaders.set("Access-Control-Allow-Credentials", "true");

        // DEBUG: Add full request info to response header (Global)
        const debugHeaders = {};
        newRequest.headers.forEach((v, k) => debugHeaders[k] = v);
        // Handle body display safely
        let debugBodyStr = bodyForRequest;
        if (typeof bodyForRequest !== 'string') {
            debugBodyStr = bodyForRequest ? "[Stream/Object]" : "null";
        }
        const debugString = `fetch("${newRequest.url}", { method: "${newRequest.method}", headers: ${JSON.stringify(debugHeaders)}, body: ${debugBodyStr} }).then(async res => console.log(res.status, await res.text()))`;
        newHeaders.set("x-debug-fetch", debugString);

        // Rewrite Set-Cookie to be compatible with cross-origin (SameSite=None)
        newHeaders.delete("Set-Cookie");
        for (const [key, value] of response.headers) {
            if (key.toLowerCase() === 'set-cookie') {
                let adjusted = value
                    .replace(/Domain=[^;]+;?/gi, "")
                    .replace(/SameSite=[^;]+;?/gi, "")
                    .replace(/Secure;?/gi, "")
                    + "; SameSite=None; Secure";
                newHeaders.append("Set-Cookie", adjusted);
            }
        }

        let responseBody = response.body;
        let status = response.status;

        // SPECIAL CASE: Login Response Interception
        // We need to extract the HttpOnly cookies and send them back in the JSON body
        // so the frontend can save them to localStorage (since it can't read Set-Cookie).
        if (internalPath.includes("login")) {
            let responseData = {};
            try { responseData = await response.json(); } catch (e) { }

            // Debug header is now set globally below

            const cookieList = [];
            for (const [key, value] of response.headers) {
                if (key.toLowerCase() === 'set-cookie') cookieList.push(value.split(';')[0]);
            }

            if (cookieList.length > 0) {
                // Inject cookies into response body
                responseData.hijacked_cookie = cookieList.join('; ');
                responseBody = JSON.stringify(responseData);
            } else {
                responseBody = JSON.stringify(responseData);
            }
        }

        // SPECIAL CASE: Search Normalization
        // The API structure varies slightly between endpoints; we normalize it here.
        if (internalPath.includes("search-metadata")) {
            const clonedRes = response.clone();
            let data = {};
            try {
                data = await clonedRes.json();
            } catch (e) {
                console.error("Failed to parse search response", e);
            }

            let list = [];
            // Try all known paths
            if (data.data && data.data.productList) list = data.data.productList;
            else if (data.productList) list = data.productList;
            else if (data.products) list = data.products;
            else if (data.data && data.data.products) list = data.data.products; // Another potential path

            // If still empty, maybe it's a different structure?
            // Let's pass the raw data in a debug field so the frontend can see it.
            const debugData = {
                original_keys: Object.keys(data),
                data_keys: data.data ? Object.keys(data.data) : null,
                raw: data
            };

            const normalizedBody = {
                products: list || [],
                debug: debugData
            };

            responseBody = JSON.stringify(normalizedBody);
            status = 200;
        }

        return new Response(responseBody, {
            status: status,
            headers: newHeaders
        });

    } catch (e) {
        return new Response(JSON.stringify({
            error: e.message,
            stack: e.stack,
            url: targetUrl,
            trace: "Proxy Error"
        }), { status: 500 });
    }
}

// --- FRONTEND APPLICATION (HTML/JS) ---
// This is served when the root URL is accessed.
const APP_HTML = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>Knuspr Recipe Shopper</title>
    <link rel="manifest" href="/manifest.json">
    <script src="https://cdn.tailwindcss.com"></script>
    <script src="https://unpkg.com/lucide@latest"></script>
    <style>
        body { background-color: #f3f4f6; font-family: sans-serif; -webkit-tap-highlight-color: transparent; }
        .knuspr-bg { background-color: #6bb64a; }
        .hidden { display: none !important; }
        .safe-pb { padding-bottom: env(safe-area-inset-bottom); }
        .loader { border-top-color: #6bb64a; animation: spinner 1s linear infinite; }
        @keyframes spinner { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
        .btn-loading { pointer-events: none; opacity: 0.7; }
    </style>
</head>
<body>

    <!-- HEADER -->
    <div class="knuspr-bg text-white p-4 sticky top-0 z-50 flex justify-between items-center shadow-md">
        <div class="flex items-center gap-2 font-bold text-lg">
            <i data-lucide="shopping-basket"></i> Knuspr Recipe Shopper
        </div>
        <div class="flex gap-4">
            <button onclick="if(store.isLoggedIn) window.app.navigate('cart'); else window.open('https://www.knuspr.de/bestellung/mein-warenkorb', '_blank')" class="relative">
                <i data-lucide="shopping-cart"></i>
                <span id="cart-badge" class="absolute -top-1 -right-2 bg-red-500 text-xs rounded-full w-5 h-5 flex items-center justify-center hidden">0</span>
            </button>
            <button onclick="window.app.navigate('settings')"><i data-lucide="settings"></i></button>
        </div>
    </div>

    <!-- WARNING BANNER -->
    <div id="login-warning" class="hidden bg-red-100 text-red-700 border border-red-200 text-center p-2 text-sm font-bold cursor-pointer hover:bg-red-200 transition-colors" onclick="window.app.navigate('settings')">
        You're not signed in to Knuspr. To add be able to add directly to your knuspr cart, click here to fix settings
    </div>

    <!-- VIEW: INPUT -->
    <div id="view-input" class="view p-6 max-w-md mx-auto">
        <div class="text-center mb-8">
            <h2 class="text-2xl font-bold text-gray-800">Welcome!</h2>
            <p class="text-gray-500 mt-2">What are we cooking today?</p>
        </div>
        <textarea id="recipe-input" class="w-full h-40 p-4 rounded-xl shadow-sm border mb-6 text-sm" placeholder="Paste Cookidoo link or text here...">https://cookidoo.de/recipes/recipe/de-DE/r47883</textarea>
        <button onclick="window.app.parseRecipe()" id="btn-parse" class="w-full py-4 rounded-xl font-bold text-white shadow-lg knuspr-bg flex justify-center gap-2 transition">
            <i data-lucide="sparkles"></i> Find Groceries
        </button>
    </div>

    <!-- VIEW: PROCESSING -->
    <div id="view-processing" class="view hidden min-h-[60vh] flex flex-col items-center justify-center">
        <div class="loader rounded-full border-4 border-t-4 border-gray-200 h-14 w-14 mb-6"></div>
        <div id="status-msg" class="font-bold text-xl text-gray-700">Thinking...</div>
    </div>

    <!-- VIEW: SELECTION -->
    <div id="view-selection" class="view hidden pb-24">
        <div class="p-4 bg-gray-100 font-bold flex justify-between items-center">
            <button onclick="window.app.navigate('input')" class="text-gray-600"><i data-lucide="arrow-left"></i> Back</button>
            <span>Found Items</span>
        </div>
        <div id="results-container" class="p-4 space-y-6"></div>
        <div class="fixed bottom-0 w-full p-4 bg-white border-t safe-pb">
            <a href="https://www.knuspr.de/bestellung/mein-warenkorb" target="_blank" class="block w-full knuspr-bg text-white font-bold py-3 rounded-xl shadow-lg text-center flex justify-center gap-2 items-center">
                <span>Checkout on Knuspr.de</span>
                <i data-lucide="external-link" size="16"></i>
            </a>
        </div>
    </div>

    <!-- VIEW: CART -->
    <div id="view-cart" class="view hidden pb-24 h-screen flex flex-col">
        <div class="p-4 bg-gray-100 font-bold flex justify-between items-center">
            <button onclick="window.app.navigate('selection')" class="text-gray-600"><i data-lucide="arrow-left"></i> Back</button>
            <span id="cart-total-header">Your Cart</span>
        </div>
        <div id="cart-container" class="p-4 flex-1 overflow-y-auto space-y-3"></div>
        <div class="p-4 bg-white border-t safe-pb">
            <a href="https://www.knuspr.de/bestellung/mein-warenkorb" target="_blank" class="block w-full knuspr-bg text-white font-bold py-3 rounded-xl shadow-lg text-center flex justify-center gap-2 items-center">
                <span>Checkout on Knuspr.de</span>
                <i data-lucide="external-link" size="16"></i>
            </a>
        </div>
    </div>

    <!-- VIEW: SETTINGS -->
    <div id="view-settings" class="view hidden p-4">
        <div class="flex items-center gap-2 mb-6 text-gray-600">
            <button onclick="window.app.navigate('input')"><i data-lucide="arrow-left"></i></button>
            <h2 class="font-bold text-xl">Settings</h2>
        </div>
        
        <div class="bg-white p-4 rounded-xl shadow-sm mb-4 border border-orange-200">
            <h3 class="font-bold mb-2 text-orange-800 text-sm">Manual Cookie Override (Advanced)</h3>
            <textarea id="set-manual-cookie" placeholder="Paste full 'Cookie: ...' string here if login fails" class="w-full h-24 p-3 border rounded-lg text-xs bg-orange-50 font-mono"></textarea>
        </div>

        <div class="bg-white p-4 rounded-xl shadow-sm mb-4">
            <h3 class="font-bold mb-2">Knuspr Login</h3>
            <div class="bg-red-100 text-red-700 p-2 rounded text-xs mb-3 border border-red-200">
                <strong>Note:</strong> Auto-login is currently unreliable due to Cloudflare protection. 
                Please use the "Manual Cookie Override" above if login fails.
            </div>
            <input id="set-email" placeholder="Email" class="w-full p-3 border rounded mb-3 bg-gray-50"/>
            <input id="set-pass" type="password" placeholder="Password" class="w-full p-3 border rounded bg-gray-50"/>
        </div>
        <div class="bg-white p-4 rounded-xl shadow-sm mb-4">
            <h3 class="font-bold mb-2">Gemini API Key</h3>
            <input id="set-key" type="password" class="w-full p-3 border rounded bg-gray-50"/>
        </div>
        <button onclick="window.app.saveSettings()" class="w-full knuspr-bg text-white font-bold py-3 rounded-xl shadow-lg">Login & Save</button>
    </div>

    <script>
        const store = { remoteCart: [], searchResults: {}, proxyUrl: window.location.origin + "/api", isLoggedIn: false };
        
        window.app = {
            navigate: (viewName) => {
                document.querySelectorAll('.view').forEach(el => el.classList.add('hidden'));
                document.getElementById('view-' + viewName).classList.remove('hidden');
                lucide.createIcons();
                if(viewName === 'cart') window.app.refreshRemoteCart();
            },
            
            init: () => {
                window.addEventListener('focus', () => {
                    if(store.isLoggedIn) window.app.refreshRemoteCart(true);
                });
                lucide.createIcons();
                document.getElementById('set-email').value = localStorage.getItem('k_email') || '';
                document.getElementById('set-pass').value = localStorage.getItem('k_pass') || '';
                document.getElementById('set-key').value = localStorage.getItem('gemini_key') || '';
                document.getElementById('set-manual-cookie').value = localStorage.getItem('k_manual_cookie') || '';
                
                const params = new URLSearchParams(window.location.search);
                const sharedText = params.get('text') || params.get('url');
                
                if(sharedText) {
                    // Extract URL if present (ignore text before it)
                    const urlMatch = sharedText.match(/(https?:\\/\\/[^\\s]+)/);
                    const cleanInput = urlMatch ? urlMatch[0] : sharedText;
                    document.getElementById('recipe-input').value = cleanInput;
                    
                    // Auto-start analysis
                    if(cleanInput) {
                        setTimeout(() => {
                            window.app.toggleParseButton();
                            window.app.parseRecipe();
                        }, 500);
                    }
                }
                
                window.app.toggleParseButton();
                document.getElementById('recipe-input').addEventListener('input', window.app.toggleParseButton);
                
                // Initial login check
                window.app.ensureLogin().then((isLoggedIn) => {
                    store.isLoggedIn = isLoggedIn;
                    if (!isLoggedIn) {
                        document.getElementById('login-warning').classList.remove('hidden');
                    } else {
                        document.getElementById('login-warning').classList.add('hidden');
                    }
                    window.app.refreshRemoteCart(true);
                });
            },

            toggleParseButton: () => {
                const val = document.getElementById('recipe-input').value;
                const btn = document.getElementById('btn-parse');
                if(val.trim()) { btn.disabled = false; btn.classList.remove('bg-gray-300'); btn.classList.add('knuspr-bg'); } 
                else { btn.disabled = true; btn.classList.add('bg-gray-300'); btn.classList.remove('knuspr-bg'); }
            },

            saveSettings: async () => {
                const email = document.getElementById('set-email').value;
                const pass = document.getElementById('set-pass').value;
                const key = document.getElementById('set-key').value;
                const manualCookie = document.getElementById('set-manual-cookie').value;

                localStorage.setItem('k_email', email); 
                localStorage.setItem('k_pass', pass); 
                localStorage.setItem('gemini_key', key);
                localStorage.setItem('k_manual_cookie', manualCookie);

                if (manualCookie && manualCookie.length > 10) {
                    localStorage.setItem('knuspr_cookie', manualCookie);
                    
                    // Verify login and update UI
                    const isLoggedIn = await window.app.checkLoginStatus();
                    store.isLoggedIn = isLoggedIn;
                    if (isLoggedIn) {
                        document.getElementById('login-warning').classList.add('hidden');
                    }

                    await window.app.refreshRemoteCart(false);
                    
                    // UX Improvement: Show success on button instead of blocking alert
                    const btn = document.querySelector('#view-settings button');
                    const originalText = btn.innerText;
                    btn.innerText = "Saved!";
                    btn.classList.add('bg-green-600');
                    
                    setTimeout(() => {
                        window.app.navigate('input');
                        btn.innerText = originalText;
                        btn.classList.remove('bg-green-600');
                    }, 500);
                    return;
                }

                const success = await window.app.performLogin(email, pass);
                store.isLoggedIn = success;
                if (success) {
                    document.getElementById('login-warning').classList.add('hidden');
                    await window.app.refreshRemoteCart(false);
                    
                    // Smooth UX (Success)
                    const btn = document.querySelector('#view-settings button');
                    const originalText = btn.innerText;
                    btn.innerText = "Saved!";
                    btn.classList.add('bg-green-600');
                    setTimeout(() => {
                        window.app.navigate('input');
                        btn.innerText = originalText;
                        btn.classList.remove('bg-green-600');
                    }, 500);
                } else {
                    document.getElementById('login-warning').classList.remove('hidden');
                    
                    // Clear cart when logged out
                    store.remoteCart = [];
                    window.app.updateCartBadge();
                    
                    // Smooth UX (Failure)
                    const btn = document.querySelector('#view-settings button');
                    const originalText = btn.innerText;
                    btn.innerText = "Login Failed";
                    btn.classList.add('bg-red-600');
                    setTimeout(() => {
                        window.app.navigate('input');
                        btn.innerText = originalText;
                        btn.classList.remove('bg-red-600');
                    }, 1000);
                }
            },

            performLogin: async (email, pass) => {
                if (!email || !pass) return false;
                console.log("[ROHLIK_DEBUG] Attempting login for:", email);
                
                try {
                    const res = await fetch(store.proxyUrl + "/login", {
                        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email, password: pass, name: ""})
                    });
                    
                    const data = await res.json();
                    console.log("[ROHLIK_DEBUG] Login response:", JSON.stringify(data, null, 2));

                    // Handle Cookie Hijacking (Essential for Proxy)
                    if (data.hijacked_cookie) {
                        localStorage.setItem('knuspr_cookie', data.hijacked_cookie);
                        console.log("[ROHLIK_DEBUG] Cookies captured.");
                    }

                    // Check for success status (200 or 202)
                    // Note: Our proxy returns the upstream status
                    const isSuccess = res.status === 200 || res.status === 202;
                    
                    if (!isSuccess) {
                        const msg = data.messages?.[0]?.content || data.message || data.error || 'Status ' + res.status;
                        console.error("[ROHLIK_DEBUG] Login failed:", msg);
                        return false;
                    }

                    // Verify User Data
                    // The user snippet checks response.data.user.id
                    // Our proxy returns the full upstream body in 'data' (or 'data.data' depending on structure)
                    // Let's check both locations
                    const userData = data.data?.user || data.user;
                    
                    if (!userData?.id) {
                        console.error("[ROHLIK_DEBUG] No user ID in response.");
                        
                        // Fallback: If we have cookies but no data (202 case), verify session
                        if (data.hijacked_cookie) {
                            console.log("[ROHLIK_DEBUG] 202 Accepted - Verifying session...");
                            return await window.app.checkLoginStatus();
                        }
                        
                        console.error("[ROHLIK_DEBUG] Login succeeded but no user data received.");
                        return false;
                    }

                    console.log(\`[ROHLIK_DEBUG] Login successful.User ID: \${ userData.id } \`);
                    return true;

                } catch(e) { 
                    console.error("[ROHLIK_DEBUG] Login error:", e);
                }
                return false;
            },

            checkLoginStatus: async () => {
                try {
                    // Prevent recursion: don't try to auto-login if this check fails
                    const res = await window.app.fetchWithAuth(store.proxyUrl + "/v2/user-profile", { skipAutoLogin: true });
                    if (res.ok) {
                        const data = await res.json();
                        if (data.data && data.data.name) {
                            console.log("Logged in as:", data.data.name);
                            return true;
                        }
                    }
                } catch(e) { console.error("Check login failed", e); }
                return false;
            },

            ensureLogin: async () => {
                const isLoggedIn = await window.app.checkLoginStatus();
                if (!isLoggedIn) {
                    console.log("User logged out, attempting auto-login...");
                    const email = localStorage.getItem('k_email');
                    const pass = localStorage.getItem('k_pass');
                    if (email && pass) {
                        const success = await window.app.performLogin(email, pass);
                        if (success) {
                            console.log("Auto-login successful");
                            return true;
                        } else {
                            console.error("Auto-login failed");
                        }
                    } else {
                        console.log("No credentials for auto-login");
                    }
                    return false;
                }
                return true;
            },

            fetchWithAuth: async (url, opts = {}) => {
                const getHeaders = () => {
                    const h = { ...opts.headers };
                    const cookie = localStorage.getItem('k_manual_cookie') || localStorage.getItem('knuspr_cookie');
                    if (cookie) h['X-Knuspr-Cookie'] = cookie;
                    return h;
                };

                const makeReq = async () => fetch(url, { ...opts, headers: getHeaders() });
                let res = await makeReq();
                
                if(res.status === 401 && !opts.skipAutoLogin) {
                    console.log("Token expired, trying auto-login...");
                    const email = localStorage.getItem('k_email');
                    const pass = localStorage.getItem('k_pass');
                    if(email && pass && await window.app.performLogin(email, pass)) {
                        console.log("Relogin success, retrying request...");
                        res = await makeReq();
                    }
                }
                return res;
            },

            refreshRemoteCart: async (silent = false) => {
                try {
                    const res = await window.app.fetchWithAuth(store.proxyUrl + "/v2/cart"); 
                    if (res.status === 401) { if(!silent) console.log("401"); return; }
                    const data = await res.json();
                    const cartData = (data.data && data.data.cart) ? data.data.cart : (data.data || data);
                    const itemsMap = cartData.items || {};
                    store.remoteCart = Object.values(itemsMap);
                    window.app.updateCartBadge();
                    if (!silent) {
                        window.app.renderCart();
                        // Also re-render results to update quantities if we are in selection view
                        if(!document.getElementById('view-selection').classList.contains('hidden')) {
                             window.app.renderResults();
                        }
                    }
                } catch(e) { console.error("Cart fetch fail", e); }
            },

            addToRealCart: async (btn, productId, quantity) => {
                const originalText = btn.innerHTML;
                btn.innerHTML = '<i data-lucide="loader-2" class="animate-spin w-4 h-4"></i>';
                try {
                    const res = await window.app.fetchWithAuth(store.proxyUrl + "/v2/cart", {
                        method: 'POST', headers: {'Content-Type': 'application/json'}, 
                        body: JSON.stringify({ productId: parseInt(productId), quantity: quantity })
                    });
                    if(res.ok) { 
                        btn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i>'; btn.classList.add('bg-green-600'); 
                        setTimeout(() => window.app.refreshRemoteCart(false), 500); 
                    } else { 
                        console.error("Add failed", res.status, await res.text());
                        btn.innerHTML = '<i data-lucide="x" class="w-4 h-4"></i>'; btn.classList.add('bg-red-500'); 
                    }
                } catch(e) { console.error(e); btn.innerHTML = '!'; }
                setTimeout(() => { btn.innerHTML = originalText; btn.classList.remove('bg-green-600', 'bg-red-500'); lucide.createIcons(); }, 2000);
            },

            changeCartQuantity: async (btn, productId, delta, fromCartView = false) => {
                const cartItem = store.remoteCart.find(i => i.productId == productId);
                const currentQty = cartItem ? (cartItem.quantity || cartItem.amount) : 0;
                const newQty = currentQty + delta;

                if (newQty <= 0 && cartItem) {
                    // Remove item
                    await window.app.removeFromRealCart(cartItem.orderFieldId, !fromCartView);
                } else {
                    if (delta > 0) {
                        // Add (POST works for adding)
                        await window.app.addToRealCart(btn, productId, delta);
                    } else {
                        // Decrease (POST -1 fails, so use PUT with absolute quantity)
                        // We pass orderFieldId as it's likely required for updates
                        await window.app.updateRealCart(btn, productId, newQty, cartItem.orderFieldId);
                    }
                }
            },

            updateRealCart: async (btn, productId, quantity, orderFieldId) => {
                const originalText = btn.innerHTML;
                btn.innerHTML = '<i data-lucide="loader-2" class="animate-spin w-4 h-4"></i>';
                try {
                    // Using PUT to set absolute quantity
                    // We include orderFieldId in URL (like DELETE) and productId in body (like POST)
                    // We also send 'amount' as alias for quantity just in case
                    const res = await window.app.fetchWithAuth(store.proxyUrl + "/v2/cart?orderFieldId=" + orderFieldId, {
                        method: 'PUT', headers: {'Content-Type': 'application/json'}, 
                        body: JSON.stringify({ 
                            productId: parseInt(productId), 
                            quantity: quantity,
                            amount: quantity,
                            id: parseInt(productId)
                        })
                    });
                    if(res.ok) { 
                        btn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i>'; btn.classList.add('bg-green-600'); 
                        setTimeout(() => window.app.refreshRemoteCart(false), 500); 
                    } else { 
                        console.error("Update failed", res.status, await res.text());
                        btn.innerHTML = '<i data-lucide="x" class="w-4 h-4"></i>'; btn.classList.add('bg-red-500'); 
                    }
                } catch(e) { console.error(e); btn.innerHTML = '!'; }
                setTimeout(() => { btn.innerHTML = originalText; btn.classList.remove('bg-green-600', 'bg-red-500'); lucide.createIcons(); }, 2000);
            },

            removeFromRealCart: async (id, skipConfirm = false) => {
                if(!skipConfirm && !confirm("Remove?")) return;
                // RESEARCH UPDATE: Using DELETE with orderFieldId (which is the item ID)
                await window.app.fetchWithAuth(store.proxyUrl + "/v2/cart?orderFieldId=" + id, {
                    method: 'DELETE', headers: {'Content-Type': 'application/json'}
                });
                window.app.refreshRemoteCart();
            },

            parseRecipe: async () => {
                window.app.refreshRemoteCart(true);
                const key = localStorage.getItem('gemini_key');
                const input = document.getElementById('recipe-input').value;
                if(!key) return alert("Missing API Key");
                window.app.navigate('processing');
                document.getElementById('status-msg').innerText = "Analyzing...";
                let textToAnalyze = input;
                if (input.startsWith('http')) {
                     try { 
                        const scrapeRes = await fetch(store.proxyUrl + "/scrape?url=" + encodeURIComponent(input)); 
                        if (scrapeRes.ok) {
                            const html = await scrapeRes.text();
                            const parser = new DOMParser();
                            const doc = parser.parseFromString(html, 'text/html');
                            
                            // Try to find JSON-LD
                            const jsonLd = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))
                                .map(el => el.textContent)
                                .find(text => text.includes('"Recipe"') || text.includes('"@type":"Recipe"'));

                            if (jsonLd) {
                                console.log("[Recipe] Found JSON-LD");
                                textToAnalyze = "JSON-LD Data: " + jsonLd;
                            } else {
                                console.log("[Recipe] No JSON-LD, using clean text");
                                doc.querySelectorAll('script, style, nav, header, footer, svg, path, noscript').forEach(el => el.remove());
                                textToAnalyze = doc.body.innerText.replace(/\s+/g, ' ').trim();
                            }
                        }
                     } catch(e) { console.error("Scrape error", e); }
                }
                // IMPROVED PROMPT: Ask for amount and score
                const prompt = "Extract ingredients from this text. Return a JSON array of objects with keys: 'name' (German string, that represents what to search for in a supermarket app. For example if the ingredient is Seleriestange, this should be Selerie), 'amount' (string, estimate if missing. For example, if the ingredient is Knoblauchzehe, this would be '1 Zehe'), 'score' (number 0-10, where 10 is specific meat/veg/specialty and 0 is pantry staple like salt/oil/water). Sort by score descending. Text: " + textToAnalyze.substring(0,30000);
                try {
                    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-09-2025:generateContent?key=" + key, {
                        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
                    });
                    const data = await res.json();
                    const cleanText = data.candidates[0].content.parts[0].text.replace(/\\\`|json/g, '').trim();
                    const ingredients = JSON.parse(cleanText);
                    // Sort by score descending
                    ingredients.sort((a, b) => b.score - a.score);
                    window.app.searchKnuspr(ingredients);
                } catch(e) { alert("Error: " + e.message); window.app.navigate('input'); }
            },

            searchKnuspr: async (ingredients) => {
                document.getElementById('status-msg').innerText = "Searching...";
                store.searchResults = {};
                for(const itemObj of ingredients) {
                    // Handle both old (string) and new (object) formats
                    const term = itemObj.name || itemObj;
                    const amount = itemObj.amount || '';
                    try {
                        const res = await window.app.fetchWithAuth(store.proxyUrl + "/search-metadata?search=" + encodeURIComponent(term) + "&companyId=1&limit=50");
                        const data = await res.json();
                        console.log(\`[SEARCH_DEBUG] Term: \${term}\`, data); // Debug log

                        let list = [];
                        if (data.products) list = data.products; // Our proxy now normalizes this
                        else if (data.data && data.data.productList) list = data.data.productList; // Fallback

                        
                        // Store with metadata
                        store.searchResults[term] = { 
                            products: list || [], 
                            amount: amount,
                            score: itemObj.score || 5 
                        };
                    } catch(e) { store.searchResults[term] = { products: [], amount: amount, score: 0 }; }
                }
                window.app.renderResults();
                window.app.navigate('selection');
            },

            renderResults: () => {
                const container = document.getElementById('results-container');
                container.innerHTML = '';
                // store.searchResults is now map of term -> { products, amount, score }
                Object.entries(store.searchResults).forEach(([term, data]) => {
                    const products = data.products || [];
                    const amount = data.amount || '';
                    
                    let itemsHtml = "";
                    if (products.length === 0) {
                        itemsHtml = '<div class="text-sm text-gray-400 italic p-2">No matches found.</div>';
                    } else {
                        itemsHtml = products.map(p => {
                            const img = p.imgPath ? 'https://cdn.knuspr.de' + p.imgPath.replace('-1000', '-250') : '';
                            const price = (p.price?.full || 0).toFixed(2);
                            const safeName = p.productName ? p.productName.split('"').join('&quot;') : 'Unknown';
                            
                            const cartItem = store.remoteCart.find(i => i.productId == p.productId);
                            const cartQty = cartItem ? (cartItem.quantity || cartItem.amount) : 0;
                            
                            let controlsHtml = '';
                            if (store.isLoggedIn) {
                                if (cartQty > 0) {
                                    controlsHtml = '<button onclick="event.stopPropagation(); window.app.changeCartQuantity(this, ' + p.productId + ', -1)" class="bg-gray-200 text-gray-700 w-7 h-7 rounded-full flex items-center justify-center shadow hover:bg-gray-300 transition-colors"><i data-lucide="minus" size="14"></i></button>' +
                                        '<span class="font-bold text-sm w-4 text-center">' + cartQty + '</span>' +
                                        '<button onclick="event.stopPropagation(); window.app.changeCartQuantity(this, ' + p.productId + ', 1)" class="bg-green-600 text-white w-7 h-7 rounded-full flex items-center justify-center shadow hover:bg-green-700 transition-colors"><i data-lucide="plus" size="14"></i></button>';
                                } else {
                                    controlsHtml = '<button data-id="' + p.productId + '" onclick="event.stopPropagation(); window.app.addToRealCart(this, this.dataset.id, 1)" class="bg-gray-900 text-white w-7 h-7 rounded-full flex items-center justify-center shadow hover:bg-green-600 transition-colors"><i data-lucide="plus" size="14"></i></button>';
                                }
                            } else {
                                controlsHtml = '<span class="text-xs text-gray-400">Login to add</span>';
                            }

                            return '<div onclick="window.open(\\\'https://www.knuspr.de/' + p.productId + '\\\', \\\'_blank\\\')" class="cursor-pointer snap-center shrink-0 w-36 border rounded-lg p-2 bg-white flex flex-col relative hover:border-green-500 transition-colors">' +
                                    '<div class="bg-gray-50 mb-2 flex items-center justify-center h-[150px]">' +
                                        '<img src="' + img + '" class="object-contain max-h-[150px] w-full">' +
                                    '</div>' +
                                    '<div class="text-xs font-medium line-clamp-2 h-8 leading-tight">' + safeName + '</div>' +
                                    '<div class="text-[10px] text-gray-500 mt-1">' + (p.textualAmount || p.unit || '') + '</div>' +
                                    '<div class="mt-auto pt-2 flex justify-between items-center border-t border-gray-50 mt-2">' +
                                        '<span class="font-bold text-green-700">€' + price + '</span>' +
                                        '<div class="flex items-center gap-1">' +
                                            controlsHtml +
                                        '</div>' +
                                    '</div>' +
                                '</div>';
                        }).join('');
                    }

                    const html = '<div class="bg-white rounded-xl shadow-sm overflow-hidden mb-4">' +
                            '<div class="bg-gray-100 px-4 py-2 font-bold text-gray-700 flex justify-between items-center">' +
                                '<div>' +
                                    term + ' <span class="text-xs font-normal text-gray-500">(' + amount + ')</span>' +
                                '</div>' +
                                '<span class="bg-white px-2 rounded text-xs border flex items-center">' + products.length + '</span>' +
                            '</div>' +
                            '<div class="p-3 flex overflow-x-auto gap-3 snap-x">' +
                                itemsHtml +
                            '</div>' +
                            '<div class="px-4 pb-2 text-xs text-right">' +
                                '<a href="https://www.knuspr.de/suche?q=' + encodeURIComponent(term) + '" target="_blank" class="text-green-600 hover:underline flex items-center justify-end gap-1">' +
                                    'Search on Knuspr.de <i data-lucide="external-link" size="12"></i>' +
                                '</a>' +
                            '</div>' +
                        '</div>';
                    container.insertAdjacentHTML('beforeend', html);
                });
                lucide.createIcons();
            },

            updateCartBadge: () => {
                const b = document.getElementById('cart-badge');
                if(store.remoteCart.length > 0) { b.innerText = store.remoteCart.length; b.classList.remove('hidden'); } else { b.classList.add('hidden'); }
            },

            renderCart: () => {
                const container = document.getElementById('cart-container');
                if(store.remoteCart.length === 0) { container.innerHTML = '<div class="text-center text-gray-400 mt-10">Empty Cart</div>'; return; }
                const total = store.remoteCart.reduce((acc, item) => acc + (item.price?.amount || item.price || 0), 0);
                document.getElementById('cart-total-header').innerText = \`Cart: €\${total.toFixed(2)}\`;
                
                container.innerHTML = store.remoteCart.map(item => {
                    const img = item.imgPath ? 'https://cdn.knuspr.de' + item.imgPath.replace('-1000', '-250') : '';
                    const safeName = (item.productName || item.name || '').split('"').join('&quot;');
                    const price = (item.price?.amount || item.price || 0).toFixed(2);
                    // FIX: Delete requires orderFieldId, not productId
                    const deleteId = item.orderFieldId; 
                    const qty = item.quantity || item.amount;
                    
                    return \`
                        <div class="bg-white p-3 rounded-xl shadow-sm border flex gap-3 items-center">
                            <div class="w-12 h-12 bg-gray-50 rounded shrink-0 flex items-center justify-center">
                                 <img src="\${img}" class="w-full h-full object-contain">
                            </div>
                            <div class="flex-1 min-w-0">
                                <div class="text-sm font-medium truncate">\${safeName}</div>
                                <div class="text-xs text-gray-500">€\${price}</div>
                            </div>
                            <div class="flex items-center gap-2">
                                <button onclick="event.stopPropagation(); window.app.changeCartQuantity(this, \${item.productId}, -1, true)" class="bg-gray-200 text-gray-700 w-8 h-8 rounded-full flex items-center justify-center shadow hover:bg-gray-300 transition-colors"><i data-lucide="minus" size="16"></i></button>
                                <span class="font-bold text-sm w-4 text-center">\${qty}</span>
                                <button onclick="event.stopPropagation(); window.app.changeCartQuantity(this, \${item.productId}, 1, true)" class="bg-green-600 text-white w-8 h-8 rounded-full flex items-center justify-center shadow hover:bg-green-700 transition-colors"><i data-lucide="plus" size="16"></i></button>
                            </div>
                        </div>
                    \`;
                }).join('');
                lucide.createIcons();
            }
        };
        window.onload = window.app.init;
    </script>
</body>
</html>`;