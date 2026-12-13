import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppConfigResponse,
  IngredientSearchResult,
  KnusprSessionStatus,
  LocationCoords,
  ParsedRecipe,
  RecipeParseRequest,
} from '../shared/types';
import { decodePickerListParam } from '../shared/pickerCodec';
import { api, ApiError } from './api/client';
import {
  addRecentRecipe,
  clearRecentRecipes,
  loadClientGeminiKey,
  loadRecentRecipes,
  loadSavedLocation,
  saveClientGeminiKey,
  saveLocation,
  type RecentRecipeEntry,
} from './lib/storage';
import { useToast } from './hooks/useToast';
import { useKnusprCart } from './hooks/useKnusprCart';
import { Header } from './components/Header';
import { RecipeInputView } from './components/RecipeInputView';
import { ProcessingView, type ProcessingStage } from './components/ProcessingView';
import { ResultsView } from './components/ResultsView';
import { CartView } from './components/CartView';
import { SettingsView } from './components/SettingsView';
import { ToastContainer } from './components/ToastContainer';

type ActiveView = 'input' | 'processing' | 'results' | 'cart' | 'settings';

const DEFAULT_COORDS: LocationCoords = { lat: '48.156', lng: '11.568' };

export function App() {
  const [view, setView] = useState<ActiveView>('input');
  const [previousView, setPreviousView] = useState<ActiveView>('input');
  const [config, setConfig] = useState<AppConfigResponse | null>(null);
  const [session, setSession] = useState<KnusprSessionStatus>({
    isLoggedIn: false,
    userName: null,
    userId: null,
  });
  const [sessionChecked, setSessionChecked] = useState(false);

  const [location, setLocation] = useState<LocationCoords>(() => loadSavedLocation(DEFAULT_COORDS));
  const [clientGeminiKey, setClientGeminiKey] = useState<string>(() => loadClientGeminiKey());
  const [recipeInput, setRecipeInput] = useState('');
  const [recentRecipes, setRecentRecipes] = useState<RecentRecipeEntry[]>(() => loadRecentRecipes());

  const [processingStage, setProcessingStage] = useState<ProcessingStage>('extracting');
  const [activeRecipe, setActiveRecipe] = useState<ParsedRecipe | null>(null);
  const [searchResults, setSearchResults] = useState<IngredientSearchResult[]>([]);

  const { toasts, push: notify, dismiss: dismissToast } = useToast();
  const handledLaunchParamRef = useRef(false);

  const handleSessionExpired = useCallback(() => {
    setSession({ isLoggedIn: false, userName: null, userId: null });
  }, []);

  const { cart, isLoading: cartLoading, pendingIds, refreshCart, changeQuantity, removeItem, clearLocalCart } =
    useKnusprCart({
      isLoggedIn: session.isLoggedIn,
      location,
      onSessionExpired: handleSessionExpired,
      notify,
    });

  const runDirectPickerFlow = useCallback(
    async (parsed: ParsedRecipe, overrideLocation?: LocationCoords) => {
      const targetLocation = overrideLocation ?? location;
      setActiveRecipe(parsed);
      setProcessingStage('searching');
      setView('processing');

      try {
        const terms = parsed.ingredients.map((i) => i.searchTerm);
        const batch = await api.searchBatch(terms, targetLocation);

        const combined: IngredientSearchResult[] = parsed.ingredients.map((ingredient, idx) => ({
          ingredient,
          products: batch.results[idx]?.products ?? [],
          error: batch.results[idx]?.error,
        }));

        setSearchResults(combined);
        setView('results');
      } catch (err) {
        notify(err instanceof Error ? err.message : 'Could not search Knuspr products.', 'error');
        setView('input');
      }
    },
    [location, notify]
  );

  const runRecipeFlow = useCallback(
    async (req: RecipeParseRequest) => {
      setView('processing');
      setProcessingStage('extracting');
      setActiveRecipe(null);

      try {
        const parsed = await api.parseRecipe(req, clientGeminiKey || undefined);
        if (parsed.ingredients.length === 0) {
          notify('No ingredients were detected in that recipe.', 'error');
          setView('input');
          return;
        }

        if (req.input) {
          setRecentRecipes(
            addRecentRecipe({
              title: parsed.title,
              input: req.input,
              ingredientCount: parsed.ingredients.length,
            })
          );
        }

        await runDirectPickerFlow(parsed);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'MISSING_GEMINI_KEY') {
          notify('Add a Gemini API key in Settings first.', 'error');
          setView('settings');
          return;
        }
        notify(err instanceof Error ? err.message : 'Could not process recipe.', 'error');
        setView('input');
      }
    },
    [clientGeminiKey, notify, runDirectPickerFlow]
  );

  // Handle direct /?list=<encoded> product picker links immediately (no Gemini key needed)
  useEffect(() => {
    if (handledLaunchParamRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const listParam = params.get('list');
    if (!listParam) return;

    const decoded = decodePickerListParam(listParam);
    if (!decoded) {
      notify('That product picker link appears invalid.', 'error');
      window.history.replaceState({}, '', window.location.pathname);
      return;
    }

    handledLaunchParamRef.current = true;
    const effectiveLocation = decoded.location ?? location;
    if (decoded.location) {
      setLocation(decoded.location);
    }
    void runDirectPickerFlow(decoded.recipe, effectiveLocation);
  }, [location, notify, runDirectPickerFlow]);

  // Initial server config and session status
  useEffect(() => {
    let active = true;

    const bootstrap = async () => {
      try {
        const [cfg, sess] = await Promise.all([
          api.getConfig(),
          api.getSession(location).catch(() => ({
            isLoggedIn: false,
            userName: null,
            userId: null,
          })),
        ]);
        if (!active) return;
        setConfig(cfg);
        setSession(sess);
        setSessionChecked(true);
      } catch {
        if (active) setSessionChecked(true);
      }
    };

    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

  // Handle Web Share Target query params (?url=... or ?text=...) once on launch
  useEffect(() => {
    if (handledLaunchParamRef.current || !config) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('list')) return;
    const shared = params.get('url') || params.get('text');
    if (!shared) return;

    handledLaunchParamRef.current = true;
    const urlMatch = shared.match(/(https?:\/\/[^\s]+)/i);
    const cleanInput = urlMatch?.[1] ?? shared.trim();
    setRecipeInput(cleanInput);

    // Strip query string so refresh doesn't re-trigger
    window.history.replaceState({}, '', window.location.pathname);

    if (cleanInput && (config.hasServerGeminiKey || clientGeminiKey)) {
      void runRecipeFlow({ input: cleanInput });
    }
  }, [clientGeminiKey, config, runRecipeFlow]);

  const handleReSearchIngredient = async (ingredientId: string, newTerm: string) => {
    try {
      const res = await api.searchSingle(newTerm, location);
      setSearchResults((prev) =>
        prev.map((row) =>
          row.ingredient.id === ingredientId
            ? {
                ingredient: { ...row.ingredient, searchTerm: newTerm },
                products: res.products,
                error: undefined,
              }
            : row
        )
      );
      notify(`Updated matches for "${newTerm}"`, 'success', 2000);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Search failed.', 'error');
    }
  };

  const openView = (target: ActiveView) => {
    if (view !== 'cart' && view !== 'settings') {
      setPreviousView(view);
    }
    setView(target);
    if (target === 'cart' && session.isLoggedIn) {
      void refreshCart(false);
    }
  };

  const handleOpenCart = () => {
    if (session.isLoggedIn) {
      openView('cart');
    } else {
      window.open('https://www.knuspr.de/bestellung/mein-warenkorb', '_blank', 'noopener,noreferrer');
    }
  };

  const missingGeminiKey = Boolean(config && !config.hasServerGeminiKey && !clientGeminiKey);

  return (
    <div className="min-h-dvh bg-canvas text-ink">
      <Header
        session={session}
        cartItemCount={cart.totalItemCount}
        cartTotalPrice={cart.totalPrice}
        onHome={() => setView(activeRecipe ? 'results' : 'input')}
        onOpenCart={handleOpenCart}
        onOpenSettings={() => openView('settings')}
      />

      {sessionChecked && !session.isLoggedIn && view !== 'settings' && (
        <div className="border-b border-amber-200/80 bg-amber-50 px-4 py-2 text-center text-xs font-medium text-amber-900">
          <span>Not signed in to Knuspr — browsing works, or </span>
          <button
            type="button"
            onClick={() => openView('settings')}
            className="font-bold underline underline-offset-2 hover:text-knuspr-700"
          >
            sign in via Settings
          </button>
          <span> to add items straight to your cart.</span>
        </div>
      )}

      <main>
        {view === 'input' && (
          <RecipeInputView
            input={recipeInput}
            onInputChange={setRecipeInput}
            onSubmit={runRecipeFlow}
            recentRecipes={recentRecipes}
            onClearRecent={() => {
              clearRecentRecipes();
              setRecentRecipes([]);
            }}
            onSelectRecent={(entry) => {
              setRecipeInput(entry.input);
              void runRecipeFlow({ input: entry.input });
            }}
            missingGeminiKey={missingGeminiKey}
            onOpenSettings={() => openView('settings')}
          />
        )}

        {view === 'processing' && (
          <ProcessingView
            stage={processingStage}
            recipeTitle={activeRecipe?.title}
            ingredientCount={activeRecipe?.ingredients.length}
          />
        )}

        {view === 'results' && activeRecipe && (
          <ResultsView
            recipe={activeRecipe}
            results={searchResults}
            cart={cart}
            pendingIds={pendingIds}
            isLoggedIn={session.isLoggedIn}
            onBack={() => {
              if (window.location.search) {
                window.history.replaceState({}, '', window.location.pathname);
              }
              setView('input');
            }}
            onChangeQuantity={(product, delta) => void changeQuantity(product, delta)}
            onReSearchIngredient={handleReSearchIngredient}
            onOpenCart={handleOpenCart}
          />
        )}

        {view === 'cart' && (
          <CartView
            cart={cart}
            isLoading={cartLoading}
            pendingIds={pendingIds}
            onBack={() => setView(activeRecipe ? 'results' : 'input')}
            onRefresh={() => void refreshCart(false)}
            onChangeQuantity={(item, delta) => void changeQuantity(item, delta)}
            onRemoveItem={(item) =>
              void removeItem(item.orderFieldId, item.productId, item.productName)
            }
          />
        )}

        {view === 'settings' && (
          <SettingsView
            config={config}
            session={session}
            location={location}
            clientGeminiKey={clientGeminiKey}
            onBack={() => setView(previousView === 'processing' ? 'input' : previousView)}
            onSessionChanged={(next) => {
              setSession(next);
              if (!next.isLoggedIn) clearLocalCart();
            }}
            onLocationChanged={(next) => {
              setLocation(next);
              saveLocation(next);
            }}
            onGeminiKeyChanged={(next) => {
              setClientGeminiKey(next);
              saveClientGeminiKey(next);
            }}
            notify={notify}
          />
        )}
      </main>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
