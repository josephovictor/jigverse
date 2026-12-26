// =====================================================
// SUPABASE CLIENT CONFIGURATION
// =====================================================

import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

const createOfflineSupabaseStub = () => {
  const noopSubscription = { unsubscribe: () => {} };
  const offlineError = new Error('Supabase is not configured in this environment.');
  const emptyQuery = {
    select: () => emptyQuery,
    insert: () => emptyQuery,
    update: () => emptyQuery,
    delete: () => emptyQuery,
    eq: () => emptyQuery,
    order: () => emptyQuery,
    limit: () => emptyQuery,
    single: async () => ({ data: null, error: offlineError }),
    then: (resolve) => resolve({ data: [], error: offlineError })
  };

  return {
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      getUser: async () => ({ data: { user: null }, error: null }),
      signInAnonymously: async () => ({ data: { user: null, session: null }, error: offlineError }),
      updateUser: async () => ({ data: { user: null }, error: offlineError }),
      signOut: async () => ({ error: null }),
      onAuthStateChange: () => ({ data: { subscription: noopSubscription } })
    },
    realtime: {
      accessToken: null,
      setAuth: () => {}
    },
    channel: () => ({
      on: () => ({ subscribe: () => ({}) }),
      subscribe: () => ({}),
      send: async () => 'ok'
    }),
    removeChannel: async () => 'ok',
    from: () => emptyQuery,
    rpc: async () => ({ data: null, error: offlineError }),
    storage: {
      from: () => ({
        upload: async () => ({ data: null, error: offlineError }),
        getPublicUrl: () => ({ data: { publicUrl: '' } })
      })
    }
  };
};

export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
        storage: typeof window !== 'undefined' ? window.localStorage : undefined,
        flowType: 'pkce'
      },
      realtime: {
        params: {
          eventsPerSecond: 10
        }
      },
      db: {
        schema: 'public'
      },
      global: {
        headers: {
          'x-application-name': 'jigsawverse'
        }
      }
    })
  : createOfflineSupabaseStub();

/**
 * Set up the realtime client to use the current access token
 */
export const setupRealtimeAuth = async () => {
  if (!isSupabaseConfigured) return false;
  const { data: { session } } = await supabase.auth.getSession();

  if (session?.access_token) {
    supabase.realtime.setAuth(session.access_token);
    return true;
  }

  return false;
};

if (isSupabaseConfigured) {
  supabase.auth.onAuthStateChange(async (event, session) => {
    if (session?.access_token) {
      supabase.realtime.setAuth(session.access_token);
    } else if (event === 'SIGNED_OUT') {
      supabase.realtime.setAuth(null);
    }
  });

  (async () => {
    if (typeof window !== 'undefined') {
      const { data } = await supabase.auth.getSession();
      if (data.session?.access_token && !supabase.realtime.accessToken) {
        supabase.realtime.setAuth(data.session.access_token);
      }
    }
  })();
}

export const isAuthenticated = async () => {
  if (!isSupabaseConfigured) return false;
  const { data: { session } } = await supabase.auth.getSession();
  return !!session;
};

export const getCurrentUser = async () => {
  if (!isSupabaseConfigured) return null;
  const { data: { user } } = await supabase.auth.getUser();
  return user;
};

export const getUserProfile = async (userId) => {
  if (!isSupabaseConfigured) return null;
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single();

  if (error) throw error;
  return data;
};

export const STORAGE_BUCKETS = {
  PUZZLE_IMAGES: 'puzzle-images',
  AVATARS: 'avatars'
};

export const TABLES = {
  PROFILES: 'profiles',
  USER_STATS: 'user_stats',
  IMAGES: 'images',
  GAMES: 'games',
  GAME_STATE: 'game_state',
  PLAYER_PRESENCE: 'player_presence'
};

export const createGameChannel = (gameId) => supabase.channel(`game:${gameId}`);
export const createPresenceChannel = () => supabase.channel('presence');

export const checkConnection = async () => {
  if (!isSupabaseConfigured) return false;
  try {
    const { error } = await supabase.auth.getSession();
    return !error;
  } catch (err) {
    console.error('Supabase connection failed:', err);
    return false;
  }
};

export const handleApiError = (error) => {
  console.error('API Error:', error);

  if (error?.code === 'PGRST116') {
    return 'Resource not found';
  }

  if (error?.code === '23505') {
    return 'Duplicate entry';
  }

  if (error?.message?.includes('JWT')) {
    return 'Session expired. Please login again.';
  }

  return error?.message || 'An unexpected error occurred';
};

export default supabase;
