import { useCallback, useEffect, useState } from 'react';
import type { KnusprCart, KnusprProduct, LocationCoords } from '../../shared/types';
import { api, ApiError } from '../api/client';
import type { ToastTone } from './useToast';

const EMPTY_CART: KnusprCart = { items: [], totalPrice: 0, totalItemCount: 0 };

interface UseKnusprCartParams {
  isLoggedIn: boolean;
  location: LocationCoords;
  onSessionExpired: () => void;
  notify: (message: string, tone?: ToastTone, durationMs?: number) => void;
}

export function useKnusprCart({
  isLoggedIn,
  location,
  onSessionExpired,
  notify,
}: UseKnusprCartParams) {
  const [cart, setCart] = useState<KnusprCart>(EMPTY_CART);
  const [isLoading, setIsLoading] = useState(false);
  const [pendingIds, setPendingIds] = useState<Set<number>>(new Set());

  const markPending = (productId: number, active: boolean) => {
    setPendingIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(productId);
      else next.delete(productId);
      return next;
    });
  };

  const refreshCart = useCallback(
    async (silent = true) => {
      if (!isLoggedIn) {
        setCart(EMPTY_CART);
        return;
      }
      if (!silent) setIsLoading(true);
      try {
        const nextCart = await api.getCart(location);
        setCart(nextCart);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setCart(EMPTY_CART);
          onSessionExpired();
        } else if (!silent) {
          notify(err instanceof Error ? err.message : 'Could not sync Knuspr cart.', 'error');
        }
      } finally {
        if (!silent) setIsLoading(false);
      }
    },
    [isLoggedIn, location, notify, onSessionExpired]
  );

  // Sync when login state changes or window regains focus
  useEffect(() => {
    void refreshCart(true);
  }, [refreshCart]);

  useEffect(() => {
    const handleFocus = () => {
      if (isLoggedIn) void refreshCart(true);
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [isLoggedIn, refreshCart]);

  const changeQuantity = useCallback(
    async (product: Pick<KnusprProduct, 'productId' | 'productName'>, delta: number) => {
      if (!isLoggedIn) {
        notify('Sign in to Knuspr in Settings to add items directly to your cart.', 'info');
        return;
      }

      const existing = cart.items.find((i) => i.productId === product.productId);
      const currentQty = existing?.quantity ?? 0;
      const nextQty = currentQty + delta;

      markPending(product.productId, true);
      try {
        let updatedCart: KnusprCart;
        if (nextQty <= 0 && existing) {
          updatedCart = await api.removeCartItem(existing.orderFieldId, location);
          notify(`Removed ${product.productName}`, 'info', 2000);
        } else if (delta > 0) {
          updatedCart = await api.addToCart(product.productId, delta, location);
          if (currentQty === 0) {
            notify(`Added ${product.productName}`, 'success', 2000);
          }
        } else if (existing) {
          updatedCart = await api.updateCartItem(
            existing.orderFieldId,
            product.productId,
            nextQty,
            location
          );
        } else {
          return;
        }
        setCart(updatedCart);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setCart(EMPTY_CART);
          onSessionExpired();
          notify('Your Knuspr session expired. Please sign in again.', 'error');
        } else {
          notify(err instanceof Error ? err.message : 'Cart update failed.', 'error');
        }
      } finally {
        markPending(product.productId, false);
      }
    },
    [cart.items, isLoggedIn, location, notify, onSessionExpired]
  );

  const removeItem = useCallback(
    async (orderFieldId: string, productId: number, productName: string) => {
      markPending(productId, true);
      try {
        const updatedCart = await api.removeCartItem(orderFieldId, location);
        setCart(updatedCart);
        notify(`Removed ${productName}`, 'info', 2000);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setCart(EMPTY_CART);
          onSessionExpired();
        } else {
          notify(err instanceof Error ? err.message : 'Could not remove item.', 'error');
        }
      } finally {
        markPending(productId, false);
      }
    },
    [location, notify, onSessionExpired]
  );

  const clearLocalCart = useCallback(() => setCart(EMPTY_CART), []);

  return {
    cart,
    isLoading,
    pendingIds,
    refreshCart,
    changeQuantity,
    removeItem,
    clearLocalCart,
  };
}
