import { Settings, ShoppingBasket, ShoppingCart } from 'lucide-react';
import type { KnusprSessionStatus } from '../../shared/types';
import { formatEuro } from '../lib/storage';

interface HeaderProps {
  session: KnusprSessionStatus;
  cartItemCount: number;
  cartTotalPrice: number;
  onHome: () => void;
  onOpenCart: () => void;
  onOpenSettings: () => void;
}

export function Header({
  session,
  cartItemCount,
  cartTotalPrice,
  onHome,
  onOpenCart,
  onOpenSettings,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-40 border-b border-knuspr-700/20 bg-knuspr-600 text-white shadow-sm backdrop-blur">
      <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3">
        <button
          id="nav-home-btn"
          type="button"
          onClick={onHome}
          className="group flex items-center gap-2.5 text-left transition-opacity hover:opacity-90"
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/15 ring-1 ring-white/25 transition-transform group-active:scale-95">
            <ShoppingBasket className="h-5 w-5 text-white" />
          </span>
          <div>
            <div className="font-display text-base font-bold leading-tight tracking-tight">
              Knuspr Recipes
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-white/80">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  session.isLoggedIn ? 'bg-lime-300' : 'bg-amber-300'
                }`}
              />
              {session.isLoggedIn
                ? session.userName || 'Signed in'
                : 'Not connected'}
            </div>
          </div>
        </button>

        <div className="flex items-center gap-2">
          <button
            id="nav-cart-btn"
            type="button"
            onClick={onOpenCart}
            aria-label="Open Knuspr cart"
            className="relative flex items-center gap-2 rounded-xl bg-white/15 px-3 py-2 text-sm font-semibold text-white ring-1 ring-white/20 transition hover:bg-white/25 active:scale-95"
          >
            <ShoppingCart className="h-4 w-4" />
            {cartItemCount > 0 ? (
              <>
                <span className="tabular-nums">{formatEuro(cartTotalPrice)}</span>
                <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-white px-1.5 text-[11px] font-bold text-knuspr-700 tabular-nums">
                  {cartItemCount}
                </span>
              </>
            ) : (
              <span className="hidden sm:inline">Cart</span>
            )}
          </button>

          <button
            id="nav-settings-btn"
            type="button"
            onClick={onOpenSettings}
            aria-label="Open settings"
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15 text-white ring-1 ring-white/20 transition hover:bg-white/25 active:scale-95"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>
      </div>
    </header>
  );
}
