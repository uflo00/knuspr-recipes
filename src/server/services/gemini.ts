import crypto from 'node:crypto';
import { GoogleGenAI, Type, type Part } from '@google/genai';
import { z } from 'zod';
import type { ExtractedIngredient, ParsedRecipe } from '../../shared/types.js';

const RawGeminiIngredientSchema = z.object({
  originalText: z.string().min(1),
  searchTerm: z.string().min(1),
  amount: z.string(),
  score: z.number().min(0).max(10),
  category: z.enum(['main', 'pantry']),
});

const RawGeminiRecipeSchema = z.object({
  title: z.string().min(1),
  servings: z.number().int().positive().nullable().optional(),
  ingredients: z.array(RawGeminiIngredientSchema),
});

const RECIPE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Short, clean name of the recipe in its original language or German.',
    },
    servings: {
      type: Type.INTEGER,
      nullable: true,
      description: 'Number of portions/servings if specified in the recipe, otherwise null.',
    },
    ingredients: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          originalText: {
            type: Type.STRING,
            description: 'The ingredient as written in the recipe (e.g. "2 Stangen Sellerie").',
          },
          searchTerm: {
            type: Type.STRING,
            description:
              'Best German supermarket search term for Knuspr.de (e.g. "Staudensellerie" for Selleriestange, "Eier" for Ei, "Knoblauch" for Knoblauchzehe). Keep concise (1-3 words).',
          },
          amount: {
            type: Type.STRING,
            description: 'Amount needed (e.g. "400 g", "2 Stück", "1 Zehe"). Estimate briefly if missing.',
          },
          score: {
            type: Type.NUMBER,
            description:
              'Shopping priority from 0 to 10: 10 = key fresh produce/meat/fish/cheese/specialty, 5 = secondary grocery item, 0-3 = basic pantry staple most households already have (salt, pepper, tap water, cooking oil, sugar, basic flour).',
          },
          category: {
            type: Type.STRING,
            enum: ['main', 'pantry'],
            description: '"pantry" for basic household staples (score <= 3), "main" for everything else.',
          },
        },
        required: ['originalText', 'searchTerm', 'amount', 'score', 'category'],
      },
    },
  },
  required: ['title', 'ingredients'],
};

const SYSTEM_INSTRUCTION = `You are a German grocery shopping assistant for Knuspr.de.
Extract all ingredients from the provided recipe (text, JSON-LD, or photo).
Rules:
1. Convert every ingredient's "searchTerm" into the cleanest German supermarket product search term used on Knuspr.de (e.g. "Selleriestange" -> "Staudensellerie", "Ei" -> "Eier", "Knoblauchzehe" -> "Knoblauch", "Parmesan frisch gerieben" -> "Parmesan").
2. Exclude tap water ("Wasser" / "Leitungswasser") unless it is sparkling/mineral water.
3. Combine exact duplicate ingredients by summing their amounts when obvious.
4. Classify basic household staples (Salz, Pfeffer, Öl, Olivenöl, Zucker, Essig, Mehl, trockene Standardgewürze) with score 0-3 and category "pantry". Classify fresh produce, meat, fish, dairy, bakery, and specialty ingredients with score 4-10 and category "main".
5. Sort ingredients by score descending.`;

export interface ExtractRecipeParams {
  apiKey: string;
  model: string;
  textContent?: string;
  imageBase64?: string;
  imageMimeType?: string;
  sourceUrl?: string | null;
  fallbackTitle?: string | null;
}

export async function extractRecipeWithGemini(params: ExtractRecipeParams): Promise<ParsedRecipe> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey });

  const parts: Part[] = [];
  if (params.imageBase64 && params.imageMimeType) {
    parts.push({
      inlineData: {
        data: params.imageBase64,
        mimeType: params.imageMimeType,
      },
    });
  }

  if (params.textContent?.trim()) {
    parts.push({
      text: `Extract the recipe title, servings, and shopping ingredients from the following content:\n\n${params.textContent.slice(0, 30_000)}`,
    });
  } else {
    parts.push({
      text: 'Read this recipe image carefully and extract the recipe title, servings, and all shopping ingredients for Knuspr.de.',
    });
  }

  const response = await ai.models.generateContent({
    model: params.model,
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: RECIPE_RESPONSE_SCHEMA,
      temperature: 0.1,
    },
  });

  const rawText = response.text?.trim();
  if (!rawText) {
    throw new Error('Gemini returned an empty response.');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error('Gemini returned malformed JSON.');
  }

  const validated = RawGeminiRecipeSchema.parse(parsedJson);

  // Deduplicate IDs cleanly while preserving distinct rows even if search terms match
  const ingredients: ExtractedIngredient[] = validated.ingredients
    .map((item, idx) => ({
      id: `${idx}-${crypto.createHash('sha1').update(`${item.searchTerm}:${item.originalText}`).digest('hex').slice(0, 8)}`,
      originalText: item.originalText.trim(),
      searchTerm: item.searchTerm.trim(),
      amount: item.amount.trim(),
      score: Math.max(0, Math.min(10, item.score)),
      category: item.score <= 3 ? ('pantry' as const) : item.category,
    }))
    .sort((a, b) => b.score - a.score);

  return {
    title: validated.title.trim() || params.fallbackTitle || 'Untitled Recipe',
    servings: validated.servings ?? null,
    sourceUrl: params.sourceUrl ?? null,
    ingredients,
  };
}
