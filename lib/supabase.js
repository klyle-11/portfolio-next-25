import { createClient } from '@supabase/supabase-js';

// Read-only Supabase client for the site. Only used at build/revalidate time on the server
// (getStaticProps), never in the browser bundle: the vars have no NEXT_PUBLIC_ prefix.
//
// SUPABASE_PUBLISHABLE_KEY is the new sb_publishable_… key. SUPABASE_ANON_KEY (the legacy
// anon JWT) is still accepted so a deploy keeps working until the new var is set; Supabase
// retires legacy keys in early 2027.
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;

if (key && key.startsWith('sb_secret_')) {
  // a secret key bypasses row-level security; the site must never hold one
  throw new Error('SUPABASE_PUBLISHABLE_KEY is set to a secret key (sb_secret_…). Use the publishable key (sb_publishable_…).');
}

export const supabase = url && key ? createClient(url, key, { auth: { persistSession: false } }) : null;
