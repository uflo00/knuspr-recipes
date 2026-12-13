import { useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  MapPin,
  Plug,
  ShieldCheck,
} from 'lucide-react';
import {
  CITY_PRESETS,
  type AppConfigResponse,
  type KnusprSessionStatus,
  type LocationCoords,
} from '../../shared/types';
import { api } from '../api/client';
import type { ToastTone } from '../hooks/useToast';

interface SettingsViewProps {
  config: AppConfigResponse | null;
  session: KnusprSessionStatus;
  location: LocationCoords;
  clientGeminiKey: string;
  onBack: () => void;
  onSessionChanged: (session: KnusprSessionStatus) => void;
  onLocationChanged: (coords: LocationCoords) => void;
  onGeminiKeyChanged: (key: string) => void;
  notify: (message: string, tone?: ToastTone) => void;
}

export function SettingsView({
  config,
  session,
  location,
  clientGeminiKey,
  onBack,
  onSessionChanged,
  onLocationChanged,
  onGeminiKeyChanged,
  notify,
}: SettingsViewProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoggingIn, setIsLoggingIn] = useState(false);

  const [showAdvancedCookie, setShowAdvancedCookie] = useState(false);
  const [manualCookie, setManualCookie] = useState('');
  const [isSavingCookie, setIsSavingCookie] = useState(false);

  const [lat, setLat] = useState(location.lat);
  const [lng, setLng] = useState(location.lng);
  const [geminiDraft, setGeminiDraft] = useState(clientGeminiKey);
  const [copiedMcp, setCopiedMcp] = useState(false);

  const mcpEndpointUrl = `${window.location.origin}/mcp`;

  const handleCopyMcpUrl = async () => {
    try {
      await navigator.clipboard.writeText(mcpEndpointUrl);
      setCopiedMcp(true);
      notify('MCP server URL copied to clipboard.', 'success');
      window.setTimeout(() => setCopiedMcp(false), 2000);
    } catch {
      notify('Could not copy URL automatically — select and copy it manually.', 'info');
    }
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setIsLoggingIn(true);
    try {
      const nextSession = await api.login(email.trim(), password, { lat, lng });
      setPassword('');
      onSessionChanged(nextSession);
      notify(`Signed in to Knuspr as ${nextSession.userName || email.trim()}`, 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Knuspr login failed.', 'error');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleManualCookie = async (e: FormEvent) => {
    e.preventDefault();
    if (!manualCookie.trim()) return;
    setIsSavingCookie(true);
    try {
      const nextSession = await api.saveManualCookie(manualCookie.trim(), { lat, lng });
      setManualCookie('');
      onSessionChanged(nextSession);
      notify('Knuspr session cookie verified and saved securely.', 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cookie verification failed.', 'error');
    } finally {
      setIsSavingCookie(false);
    }
  };

  const handleLogout = async () => {
    await api.logout();
    onSessionChanged({ isLoggedIn: false, userName: null, userId: null });
    notify('Signed out of Knuspr.', 'info');
  };

  const handleSavePreferences = (e: FormEvent) => {
    e.preventDefault();
    onLocationChanged({ lat: lat.trim() || '48.156', lng: lng.trim() || '11.568' });
    onGeminiKeyChanged(geminiDraft.trim());
    notify('Preferences saved.', 'success');
  };

  return (
    <section className="mx-auto max-w-xl px-4 pb-12 pt-5">
      <div className="mb-5 flex items-center gap-3">
        <button
          id="btn-settings-back"
          type="button"
          onClick={onBack}
          aria-label="Back to recipe input"
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-border bg-surface text-ink-muted transition hover:bg-surface-muted hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div>
          <h1 className="font-display text-xl font-extrabold text-ink">Settings</h1>
          <p className="text-xs text-ink-muted">Knuspr account, delivery area, and AI configuration</p>
        </div>
      </div>

      {/* Knuspr Account */}
      <div className="mb-4 rounded-2xl border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-knuspr-600" />
            <h2 className="font-display text-sm font-bold text-ink">Knuspr.de Account</h2>
          </div>
          {session.isLoggedIn && (
            <span className="inline-flex items-center gap-1 rounded-full bg-knuspr-50 px-2.5 py-0.5 text-xs font-semibold text-knuspr-700">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Connected
            </span>
          )}
        </div>

        {session.isLoggedIn ? (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-knuspr-50/70 px-3.5 py-3">
            <div>
              <div className="text-sm font-semibold text-ink">
                {session.userName || 'Knuspr Member'}
              </div>
              <div className="text-xs text-ink-muted">
                Session stored in an encrypted HttpOnly cookie. Your password is never saved.
              </div>
            </div>
            <button
              id="btn-logout"
              type="button"
              onClick={handleLogout}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-border bg-white px-3 py-2 text-xs font-semibold text-ink transition hover:border-red-300 hover:bg-red-50 hover:text-red-700"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </button>
          </div>
        ) : (
          <form onSubmit={handleLogin} className="space-y-3">
            <p className="text-xs leading-relaxed text-ink-muted">
              Sign in to add ingredients directly to your live Knuspr cart. Credentials are sent
              once to Knuspr.de to create an encrypted HttpOnly session cookie — your password is
              never stored in the browser.
            </p>
            <input
              id="set-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Knuspr email"
              required
              className="w-full rounded-xl border border-border bg-canvas px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted/60 focus:border-knuspr-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-knuspr-500/20"
            />
            <input
              id="set-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Knuspr password"
              required
              className="w-full rounded-xl border border-border bg-canvas px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted/60 focus:border-knuspr-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-knuspr-500/20"
            />
            <button
              id="btn-knuspr-login"
              type="submit"
              disabled={isLoggingIn}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-knuspr-600 py-2.5 text-sm font-bold text-white shadow-xs transition hover:bg-knuspr-700 disabled:opacity-60"
            >
              {isLoggingIn && <Loader2 className="h-4 w-4 animate-spin" />}
              Sign in to Knuspr
            </button>
          </form>
        )}

        {/* Collapsible manual cookie override */}
        <div className="mt-3 border-t border-border/70 pt-3">
          <button
            type="button"
            onClick={() => setShowAdvancedCookie((v) => !v)}
            className="flex w-full items-center justify-between text-xs font-medium text-ink-muted hover:text-ink"
          >
            <span>Advanced: Manual Knuspr cookie</span>
            {showAdvancedCookie ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>

          {showAdvancedCookie && (
            <form onSubmit={handleManualCookie} className="mt-2.5 space-y-2.5">
              <textarea
                id="set-manual-cookie"
                rows={3}
                value={manualCookie}
                onChange={(e) => setManualCookie(e.target.value)}
                placeholder="Paste your Knuspr Cookie header string if direct login is blocked..."
                className="w-full rounded-xl border border-amber-300 bg-amber-50/50 p-2.5 font-mono text-xs text-ink focus:border-amber-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={isSavingCookie || !manualCookie.trim()}
                className="inline-flex items-center gap-2 rounded-xl bg-ink px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-knuspr-700 disabled:opacity-50"
              >
                {isSavingCookie && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Verify & Save Cookie
              </button>
            </form>
          )}
        </div>
      </div>

      {/* Location + Gemini Preferences */}
      <form onSubmit={handleSavePreferences} className="space-y-4">
        <div className="rounded-2xl border border-border bg-surface p-4 shadow-xs">
          <div className="mb-3 flex items-center gap-2">
            <MapPin className="h-4 w-4 text-knuspr-600" />
            <h2 className="font-display text-sm font-bold text-ink">Delivery Area</h2>
          </div>

          <div className="mb-3 flex flex-wrap gap-1.5">
            {CITY_PRESETS.map((city) => {
              const active = lat === city.lat && lng === city.lng;
              return (
                <button
                  key={city.name}
                  type="button"
                  onClick={() => {
                    setLat(city.lat);
                    setLng(city.lng);
                  }}
                  className={`rounded-full px-3 py-1 text-xs font-semibold transition ${
                    active
                      ? 'bg-knuspr-600 text-white'
                      : 'bg-surface-muted text-ink-muted hover:bg-knuspr-50 hover:text-knuspr-700'
                  }`}
                >
                  {city.name}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="set-lat" className="mb-1 block text-[11px] font-medium text-ink-muted">
                Latitude
              </label>
              <input
                id="set-lat"
                value={lat}
                onChange={(e) => setLat(e.target.value)}
                placeholder="48.156"
                className="w-full rounded-xl border border-border bg-canvas px-3 py-2 text-sm tabular-nums text-ink focus:border-knuspr-500 focus:bg-white focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="set-lng" className="mb-1 block text-[11px] font-medium text-ink-muted">
                Longitude
              </label>
              <input
                id="set-lng"
                value={lng}
                onChange={(e) => setLng(e.target.value)}
                placeholder="11.568"
                className="w-full rounded-xl border border-border bg-canvas px-3 py-2 text-sm tabular-nums text-ink focus:border-knuspr-500 focus:bg-white focus:outline-none"
              />
            </div>
          </div>
          <p className="mt-2 text-xs text-ink-muted">
            Used by Knuspr to check local warehouse stock and pricing.
          </p>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4 shadow-xs">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-knuspr-600" />
              <h2 className="font-display text-sm font-bold text-ink">Gemini AI Key</h2>
            </div>
            {config?.hasServerGeminiKey && (
              <span className="rounded-full bg-knuspr-50 px-2.5 py-0.5 text-[11px] font-semibold text-knuspr-700">
                Server key active
              </span>
            )}
          </div>
          <p className="mb-3 text-xs leading-relaxed text-ink-muted">
            {config?.hasServerGeminiKey
              ? `This server already has a Gemini key configured (${config.geminiModel}). Leave blank unless you want to override it with your own key.`
              : `Enter a Google AI Studio Gemini API key (sent via request header to ${config?.geminiModel || 'gemini-2.5-flash'}).`}
          </p>
          <input
            id="set-gemini-key"
            type="password"
            value={geminiDraft}
            onChange={(e) => setGeminiDraft(e.target.value)}
            placeholder={
              config?.hasServerGeminiKey
                ? 'Optional personal key override'
                : 'AIzaSy...'
            }
            className="w-full rounded-xl border border-border bg-canvas px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted/60 focus:border-knuspr-500 focus:bg-white focus:outline-none"
          />
        </div>

        <button
          id="btn-save-preferences"
          type="submit"
          className="w-full rounded-xl bg-ink py-3 text-sm font-bold text-white shadow-xs transition hover:bg-knuspr-700"
        >
          Save Preferences
        </button>
      </form>

      {/* Gemini Custom App / MCP Connector */}
      <div className="mt-5 rounded-2xl border border-border bg-surface p-4 shadow-xs">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Plug className="h-4 w-4 text-knuspr-600" />
            <h2 className="font-display text-sm font-bold text-ink">Gemini Connector (MCP)</h2>
          </div>
          <span className="rounded-full bg-knuspr-50 px-2.5 py-0.5 text-[11px] font-semibold text-knuspr-700">
            OAuth 2.1 + DCR
          </span>
        </div>

        <p className="mb-3 text-xs leading-relaxed text-ink-muted">
          Connect Knuspr directly inside <strong>gemini.google.com</strong> (<em>Settings → Connected
          Apps → Custom apps</em>). Leave Client ID &amp; Secret blank — OAuth 2.1 Dynamic Client
          Registration handles it automatically.
        </p>

        <div className="flex items-center gap-2 rounded-xl border border-border bg-canvas px-3 py-2">
          <code id="mcp-endpoint-url" className="min-w-0 flex-1 truncate font-mono text-xs text-ink">
            {mcpEndpointUrl}
          </code>
          <button
            id="btn-copy-mcp-url"
            type="button"
            onClick={handleCopyMcpUrl}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1.5 text-xs font-semibold text-ink shadow-2xs ring-1 ring-border transition hover:border-knuspr-500 hover:text-knuspr-700"
          >
            {copiedMcp ? <Check className="h-3.5 w-3.5 text-knuspr-600" /> : <Copy className="h-3.5 w-3.5" />}
            {copiedMcp ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
    </section>
  );
}
