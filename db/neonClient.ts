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

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 15_000
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, controller ? { ...options, signal: controller.signal } : options);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchAnonymousToken(forceRefresh = false): Promise<string> {
  if (!AUTH_URL) {
    throw new Error('Neon Auth URL is missing in app configuration.');
  }

  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedToken.expiresAtMs - 60_000 > now) {
    return cachedToken.token;
  }

  if (inFlightTokenPromise) {
    const existing = await inFlightTokenPromise;
    if (!existing) throw new Error('Unable to acquire Neon Auth token.');
    return existing;
  }

  let lastErr: Error | null = null;

  inFlightTokenPromise = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchWithTimeout(`${AUTH_URL}/token/anonymous`, { method: 'GET' }, 15_000);
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          lastErr = new Error(`Neon Auth failed (HTTP ${res.status})${body ? `: ${body.slice(0, 120)}` : ''}`);
          if (attempt === 0 && res.status >= 500) continue;
          return null;
        }
        const data = await res.json();
        if (!data?.token) {
          lastErr = new Error('Neon Auth returned no token.');
          return null;
        }
        const expiresAtMs =
          typeof data.expires_at === 'number'
            ? data.expires_at * 1000
            : Date.now() + 50 * 60_000;
        cachedToken = { token: data.token, expiresAtMs };
        return data.token;
      } catch (err: any) {
        const msg =
          err?.name === 'AbortError'
            ? 'Neon Auth request timed out.'
            : err?.message || String(err);
        lastErr = new Error(`Neon Auth network error: ${msg}`);
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }
    return null;
  })();

  try {
    const token = await inFlightTokenPromise;
    if (!token) {
      throw lastErr || new Error('Unable to acquire Neon Auth token.');
    }
    return token;
  } finally {
    inFlightTokenPromise = null;
  }
}

async function neonFetch(
  path: string,
  options: RequestInit = {},
  retryOnUnauthorized = true
): Promise<Response> {
  if (!DATA_API_URL) {
    throw new Error('Neon Data API URL is missing in app configuration.');
  }

  const token = await fetchAnonymousToken(false);

  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
    Authorization: `Bearer ${token}`,
  };

  let res: Response;
  try {
    res = await fetchWithTimeout(`${DATA_API_URL}${path}`, {
      ...options,
      headers,
    }, 20_000);
  } catch (err: any) {
    const msg =
      err?.name === 'AbortError'
        ? 'Neon Data API request timed out.'
        : err?.message || String(err);
    throw new Error(`Neon Data API network error: ${msg}`);
  }

  // Token may have expired or rotated — refresh once and retry
  if (res.status === 401 && retryOnUnauthorized) {
    cachedToken = null;
    const freshToken = await fetchAnonymousToken(true);
    return fetchWithTimeout(`${DATA_API_URL}${path}`, {
      ...options,
      headers: {
        ...(options.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${freshToken}`,
      },
    }, 20_000);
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
  const pageSize = 250;
  let offset = 0;
  const allRows: RemoteGojol[] = [];

  while (true) {
    const queryParts = [
      'select=*',
      'order=id.asc',
      `limit=${encodeURIComponent(String(pageSize))}`,
      `offset=${encodeURIComponent(String(offset))}`,
    ];
    if (sinceIso) {
      queryParts.push(`updated_at=gt.${encodeURIComponent(sinceIso)}`);
    }

    const res = await neonFetch(`/gojols?${queryParts.join('&')}`, { method: 'GET' });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Neon pull failed (HTTP ${res.status}): ${body.slice(0, 160)}`);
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
