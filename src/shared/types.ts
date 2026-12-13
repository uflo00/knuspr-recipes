export interface ExtractedIngredient {
  id: string;
  originalText: string;
  searchTerm: string;
  amount: string;
  score: number;
  category: 'main' | 'pantry';
}

export interface ParsedRecipe {
  title: string;
  servings: number | null;
  sourceUrl: string | null;
  ingredients: ExtractedIngredient[];
}

export type SupportedRecipeImageMime =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/heic'
  | 'image/heif';

export interface RecipeParseRequest {
  input?: string;
  imageBase64?: string;
  imageMimeType?: SupportedRecipeImageMime;
}

export interface KnusprProduct {
  productId: number;
  productName: string;
  imgPath: string | null;
  imageUrl: string | null;
  price: number;
  unitPrice: number | null;
  unitPriceUnit: string | null;
  textualAmount: string;
  inStock: boolean;
  productUrl: string;
}

export interface KnusprCartItem {
  productId: number;
  orderFieldId: string;
  productName: string;
  imageUrl: string | null;
  price: number;
  quantity: number;
  textualAmount: string;
  productUrl: string;
}

export interface KnusprCart {
  items: KnusprCartItem[];
  totalPrice: number;
  totalItemCount: number;
}

export interface KnusprSessionStatus {
  isLoggedIn: boolean;
  userName: string | null;
  userId: string | null;
}

export interface AppConfigResponse {
  hasServerGeminiKey: boolean;
  defaultLocation: {
    lat: string;
    lng: string;
  };
  geminiModel: string;
}

export interface IngredientSearchResult {
  ingredient: ExtractedIngredient;
  products: KnusprProduct[];
  error?: string;
}

export interface LocationCoords {
  lat: string;
  lng: string;
}

export const CITY_PRESETS: Array<{ name: string; lat: string; lng: string }> = [
  { name: 'Munich', lat: '48.156', lng: '11.568' },
  { name: 'Frankfurt', lat: '50.1109', lng: '8.6821' },
  { name: 'Berlin', lat: '52.5200', lng: '13.4050' },
  { name: 'Hamburg', lat: '53.5511', lng: '9.9937' },
  { name: 'Augsburg', lat: '48.3705', lng: '10.8978' },
];
