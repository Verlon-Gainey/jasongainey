import { FunctionsHttpError } from '@supabase/supabase-js';

/**
 * supabase-js wraps ANY non-2xx response from an Edge Function in a
 * generic FunctionsHttpError whose `.message` is always the same fixed
 * string ("Edge Function returned a non-2xx status code") — it never
 * automatically surfaces the actual JSON body underneath. Every function
 * in this project returns a specific, useful message via jsonError()
 * (`{ error: "..." }`), but nothing was ever reading it back out, so
 * every error shown to a user across the app was this same unhelpful
 * generic text regardless of what actually went wrong server-side.
 *
 * Use this instead of `error.message` anywhere a functions.invoke() call
 * might fail.
 */
export async function getFunctionErrorMessage(
  error: unknown,
  fallback = 'Something went wrong',
): Promise<string> {
  if (error instanceof FunctionsHttpError) {
    try {
      const body = await error.context.json();
      if (body?.error) return body.error;
    } catch {
      // Response body wasn't JSON, or reading it failed — fall through.
    }
  }
  if (error instanceof Error) return error.message;
  return fallback;
}
