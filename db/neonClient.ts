export interface RemoteGojol {
  id: number;
  title: string;
  artist: string | null;
  category: string;
  content: string;
  is_favorite: boolean;
  is_approved: boolean;
  created_at: string;
  updated_at: string;
}

const rawDataApiUrl = process.env.EXPO_PUBLIC_NEON_DATA_API_URL || '';
const rawAuthUrl = process.env.EXPO_PUBLIC_NEON_AUTH_URL || '';

const DATA_API_URL = rawDataApiUrl.replace(/\/+$/, '');
const AUTH_URL = rawAuthUrl.replace(/\/+$/, '');

if (!DATA_API_URL || !AUTH_URL) {
  console.warn(
    'Neon Data API URL or Auth URL is missing. Cloud sync will be disabled; running in local-only mode.'
  );
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

let cachedToken: CachedToken | null = null;
let inFlightTokenPromise: Promise<string | null> | null = null;

export function isNeonConfigured(): boolean {
  return Boolean(DATA_API_URL && AUTH_URL);
}

async function fetchAnonymousToken(forceRefresh = false): Promise<string | null> {
  if (!AUTH_URL) return null;

  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedToken.expiresAtMs - 60_000 > now) {
    return cachedToken.token;
  }

  if (inFlightTokenPromise) {
    return inFlightTokenPromise;
  }

  inFlightTokenPromise = (async () => {
    try {
      const res = await fetch(`${AUTH_URL}/token/anonymous`, { method: 'GET' });
      if (!res.ok) {
        console.warn(`Neon Auth anonymous token request failed: HTTP ${res.status}`);
        return null;
      }
      const data = await res.json();
      if (!data?.token) {
        return null;
      }
      const expiresAtMs =
        typeof data.expires_at === 'number'
          ? data.expires_at * 1000
          : Date.now() + 50 * 60_000;
      cachedToken = { token: data.token, expiresAtMs };
      return data.token;
    } catch (err) {
      console.warn('Failed to fetch Neon anonymous token:', err);
      return null;
    } finally {
      inFlightTokenPromise = null;
    }
  })();

  return inFlightTokenPromise;
}

async function neonFetch(
  path: string,
  options: RequestInit = {},
  retryOnUnauthorized = true
): Promise<Response> {
  if (!DATA_API_URL) {
    throw new Error('Neon Data API URL is not configured.');
  }

  const token = await fetchAnonymousToken(false);
  if (!token) {
    throw new Error('Unable to acquire Neon Auth token.');
  }

  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
    Authorization: `Bearer ${token}`,
  };

  const res = await fetch(`${DATA_API_URL}${path}`, {
    ...options,
    headers,
  });

  // Token may have expired or rotated — refresh once and retry
  if (res.status === 401 && retryOnUnauthorized) {
    cachedToken = null;
    const freshToken = await fetchAnonymousToken(true);
    if (!freshToken) return res;
    return fetch(`${DATA_API_URL}${path}`, {
      ...options,
      headers: {
        ...(options.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${freshToken}`,
      },
    });
  }

  return res;
}

export async function isNeonOnline(): Promise<boolean> {
  if (!isNeonConfigured()) return false;
  try {
    const res = await neonFetch('/gojols?select=id&limit=1', { method: 'GET' });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchRemoteGojols(sinceIso?: string | null): Promise<RemoteGojol[]> {
  const pageSize = 500;
  let offset = 0;
  const allRows: RemoteGojol[] = [];

  while (true) {
    const params = new URLSearchParams({
      select: '*',
      order: 'id.asc',
      limit: String(pageSize),
      offset: String(offset),
    });
    if (sinceIso) {
      params.append('updated_at', `gt.${sinceIso}`);
    }

    const res = await neonFetch(`/gojols?${params.toString()}`, { method: 'GET' });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Neon pull failed (HTTP ${res.status}): ${body}`);
    }

    const page: any[] = await res.json();
    if (!Array.isArray(page) || page.length === 0) break;

    for (const row of page) {
      allRows.push({
        id: Number(row.id),
        title: row.title,
        artist: row.artist ?? null,
        category: row.category || 'General',
        content: row.content || '',
        is_favorite: Boolean(row.is_favorite),
        is_approved: Boolean(row.is_approved),
        created_at: row.created_at,
        updated_at: row.updated_at,
      });
    }

    if (page.length < pageSize) break;
    offset += pageSize;
  }

  return allRows;
}

export async function submitPendingGojol(payload: {
  title: string;
  artist: string | null;
  category: string;
  content: string;
  created_at: string;
  updated_at: string;
}): Promise<{ ok: boolean; status: number; row?: RemoteGojol; error?: string }> {
  const res = await neonFetch('/gojols', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({
      title: payload.title,
      artist: payload.artist,
      category: payload.category,
      content: payload.content,
      is_favorite: false,
      is_approved: false,
      created_at: payload.created_at,
      updated_at: payload.updated_at,
    }),
  });

  if (!res.ok) {
    return { ok: false, status: res.status, error: await res.text() };
  }

  const rows = await res.json();
  const created = Array.isArray(rows) ? rows[0] : rows;
  return {
    ok: true,
    status: res.status,
    row: created
      ? {
          id: Number(created.id),
          title: created.title,
          artist: created.artist ?? null,
          category: created.category || 'General',
          content: created.content || '',
          is_favorite: Boolean(created.is_favorite),
          is_approved: Boolean(created.is_approved),
          created_at: created.created_at,
          updated_at: created.updated_at,
        }
      : undefined,
  };
}

export async function updateRemoteGojol(
  id: number,
  patch: Partial<Omit<RemoteGojol, 'id' | 'created_at'>>
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await neonFetch(`/gojols?id=eq.${encodeURIComponent(String(id))}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(patch),
  });

  if (!res.ok) {
    return { ok: false, status: res.status, error: await res.text() };
  }
  return { ok: true, status: res.status };
}

export async function deleteRemoteGojol(
  id: number
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await neonFetch(`/gojols?id=eq.${encodeURIComponent(String(id))}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' },
  });

  if (!res.ok) {
    return { ok: false, status: res.status, error: await res.text() };
  }
  return { ok: true, status: res.status };
}
