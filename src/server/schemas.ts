import { z } from 'zod';

export const RecipeParseRequestSchema = z
  .object({
    input: z.string().max(40_000).optional(),
    imageBase64: z.string().max(8_000_000).optional(),
    imageMimeType: z
      .enum(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
      .optional(),
  })
  .refine(
    (data) => Boolean(data.input?.trim()) || Boolean(data.imageBase64),
    'Provide a recipe URL, recipe text, or a recipe photo.'
  );
