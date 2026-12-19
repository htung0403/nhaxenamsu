import { createClient } from '@supabase/supabase-js';
import { env } from './env';

// Uses Node 20 built-in native fetch (Undici) instead of legacy cross-fetch/node-fetch@2.
// Service role client bypasses RLS - use carefully for administrative tasks
export const supabaseService = createClient(
  env.SUPABASE_URL,
  env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  }
);

// Anon client for public or user-authenticated operations
export const supabaseAnon = createClient(
  env.SUPABASE_URL,
  env.SUPABASE_ANON_KEY
);

/**
 * Helper to get a Supabase client with the user's JWT
 * This is used for operations that must respect RLS
 */
export const getSupabaseUser = (token: string) => {
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    global: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });
};
