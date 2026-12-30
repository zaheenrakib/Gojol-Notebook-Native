import React, { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { SQLiteProvider, useSQLiteContext } from 'expo-sqlite';
import {
  isNeonConfigured,
  fetchRemoteGojols,
  submitPendingGojol,
  updateRemoteGojol,
  deleteRemoteGojol,
} from './neonClient';
import { Gojol, GojolInput } from './types';

interface GojolContextType {
  refreshKey: number;
  refreshDb: () => void;
  getGojols: (search?: string, category?: string, favoritesOnly?: boolean, approvedOnly?: boolean) => Promise<Gojol[]>;
  getGojolById: (id: number) => Promise<Gojol | null>;
  addGojol: (gojol: GojolInput) => Promise<void>;
  updateGojol: (id: number, gojol: Partial<GojolInput>) => Promise<void>;
  deleteGojol: (id: number) => Promise<void>;
  toggleFavorite: (id: number, isFavorite: boolean) => Promise<void>;
  approveGojol: (id: number) => Promise<void>;
  isAdmin: boolean;
  authenticateAdmin: (passcode: string) => boolean;
  logoutAdmin: () => void;
  isSyncing: boolean;
  syncError: string | null;
  syncData: () => Promise<void>;
  exportDatabase: () => Promise<string>;
  importDatabase: (jsonString: string) => Promise<{ success: boolean; count: number }>;
}

const GojolContext = createContext<GojolContextType | null>(null);

export async function initializeDatabase(db: any) {
  // Create tables
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS gojols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      artist TEXT,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      is_approved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      synced INTEGER NOT NULL DEFAULT 1,
      deleted INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sync_metadata (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // Safe migration to add is_approved column if it doesn't exist in local SQLite
  try {
    await db.execAsync(`ALTER TABLE gojols ADD COLUMN is_approved INTEGER NOT NULL DEFAULT 0;`);
    console.log("Migration: Added is_approved column to SQLite.");
  } catch (e) {
    // Ignore error if column already exists
  }

  // One-time migration to approve all existing local songs
  try {
    const migrationDone = await db.getFirstAsync(
      "SELECT value FROM sync_metadata WHERE key = 'approve_existing_migration'"
    );
    if (!migrationDone) {
      await db.runAsync('UPDATE gojols SET is_approved = 1');
      await db.runAsync(
        "INSERT INTO sync_metadata (key, value) VALUES ('approve_existing_migration', 'done')"
      );
      console.log("Migration: Approved all existing local songs.");
    }
  } catch (e) {
    console.error("Migration 'approve_existing_migration' failed:", e);
  }
}

function GojolProviderInner({ children }: { children: React.ReactNode }) {
  const db = useSQLiteContext();
  const [refreshKey, setRefreshKey] = useState(0);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const isMountedRef = React.useRef(true);
  const isSyncingRef = React.useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshDb = useCallback(() => {
    setRefreshKey(prev => prev + 1);
  }, []);

  const authenticateAdmin = useCallback((passcode: string): boolean => {
    const correctPasscode = process.env.EXPO_PUBLIC_ADMIN_PASSCODE || '@Admin123';
    console.log(`[Admin Auth] Entered: "${passcode}", Expected: "${correctPasscode}"`);
    if (passcode === correctPasscode) {
      setIsAdmin(true);
      return true;
    }
    return false;
  }, []);

  const logoutAdmin = useCallback(() => {
    setIsAdmin(false);
  }, []);

  // Background Sync Engine
  const syncData = useCallback(async () => {
    if (isSyncingRef.current) return;
    if (!isNeonConfigured()) {
      const msg = 'Cloud database URLs are missing in this build.';
      console.warn(msg);
      if (isMountedRef.current) setSyncError(msg);
      return;
    }

    isSyncingRef.current = true;
    if (isMountedRef.current) {
      setIsSyncing(true);
      setSyncError(null);
    }

    try {
      console.log("Starting database sync...");

      // 1. PUSH local changes to Neon (where synced = 0)
      if (!isMountedRef.current) return;
      const unsynced = await db.getAllAsync<any>(
        'SELECT * FROM gojols WHERE synced = 0'
      );

      for (const row of unsynced) {
        if (!isMountedRef.current) return;
        if (row.deleted === 1) {
          // Soft deleted locally, attempt remote delete on Neon
          const res = await deleteRemoteGojol(row.id);
          if (res.ok) {
            await db.runAsync('DELETE FROM gojols WHERE id = ?', [row.id]);
          } else if (res.status === 401 || res.status === 403) {
            console.warn(
              `Skipped remote delete of ID ${row.id}: anonymous role cannot delete (HTTP ${res.status}).`
            );
          } else {
            console.error(`Failed to push deletion of ID ${row.id}:`, res.error);
          }
        } else if (row.is_approved === 0) {
          // New pending submission — omit local id so Postgres assigns a collision-free ID
          const res = await submitPendingGojol({
            title: row.title,
            artist: row.artist || null,
            category: row.category,
            content: row.content,
            created_at: row.created_at,
            updated_at: row.updated_at,
          });
          if (res.ok) {
            await db.runAsync('UPDATE gojols SET synced = 1 WHERE id = ?', [row.id]);
          } else {
            console.error(`Failed to push pending song ID ${row.id}:`, res.error);
          }
        } else {
          // Approved song edited locally — attempt PATCH on Neon
          const res = await updateRemoteGojol(row.id, {
            title: row.title,
            artist: row.artist || null,
            category: row.category,
            content: row.content,
            is_approved: true,
            updated_at: row.updated_at,
          });
          if (res.ok) {
            await db.runAsync('UPDATE gojols SET synced = 1 WHERE id = ?', [row.id]);
          } else if (res.status === 401 || res.status === 403) {
            console.warn(
              `Skipped remote update of ID ${row.id}: anonymous role cannot modify approved songs (HTTP ${res.status}).`
            );
          } else {
            console.error(`Failed to push update of ID ${row.id}:`, res.error);
          }
        }
      }

      // 2. PULL remote changes from Neon (force full pull if local DB is empty or switching to Neon)
      const countRow = await db.getFirstAsync<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM gojols WHERE deleted = 0'
      );
      const neonSyncMeta = await db.getFirstAsync<{ value: string }>(
        "SELECT value FROM sync_metadata WHERE key = 'neon_initial_sync_done'"
      );
      const syncMeta = await db.getFirstAsync<{ value: string }>(
        "SELECT value FROM sync_metadata WHERE key = 'last_sync_time'"
      );
      const needsFullPull = !countRow || countRow.cnt === 0 || !neonSyncMeta;
      const lastSyncTime = needsFullPull ? null : (syncMeta ? syncMeta.value : null);

      const remoteData = await fetchRemoteGojols(lastSyncTime);

      if (remoteData.length > 0) {
        console.log(`Pulled ${remoteData.length} changes from Neon.`);
        await db.withTransactionAsync(async () => {
          for (const item of remoteData) {
            const isFavoriteVal = item.is_favorite ? 1 : 0;
            const isApprovedVal = item.is_approved ? 1 : 0;
            // Atomic upsert: preserves per-device local is_favorite and avoids per-row SELECT
            await db.runAsync(
              `INSERT INTO gojols (id, title, artist, category, content, is_favorite, is_approved, created_at, updated_at, synced, deleted)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
               ON CONFLICT(id) DO UPDATE SET
                 title = excluded.title,
                 artist = excluded.artist,
                 category = excluded.category,
                 content = excluded.content,
                 is_approved = excluded.is_approved,
                 created_at = excluded.created_at,
                 updated_at = excluded.updated_at,
                 synced = 1,
                 deleted = 0
               WHERE excluded.updated_at > gojols.updated_at`,
              [item.id, item.title, item.artist || null, item.category, item.content, isFavoriteVal, isApprovedVal, item.created_at, item.updated_at]
            );
          }
        });
      }

      // 3. Update sync metadata
      const currentSyncTime = new Date().toISOString();
      await db.runAsync(
        "INSERT INTO sync_metadata (key, value) VALUES ('neon_initial_sync_done', 'true') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      );
      await db.runAsync(
        "INSERT INTO sync_metadata (key, value) VALUES ('last_sync_time', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [currentSyncTime]
      );

      console.log("Database sync completed.");
      if (isMountedRef.current) {
        setSyncError(null);
        refreshDb();
      }
    } catch (e: any) {
      const msg = e?.message || 'Unable to sync with Neon database.';
      if (isMountedRef.current) {
        console.error("Sync error:", e);
        setSyncError(msg);
      } else {
        console.log("Sync cancelled: Database connection closed or component unmounted.");
      }
    } finally {
      isSyncingRef.current = false;
      if (isMountedRef.current) {
        setIsSyncing(false);
      }
    }
  }, [db, refreshDb]);

  // Trigger sync on startup
  useEffect(() => {
    syncData();
  }, [syncData]);

  const getGojols = useCallback(async (search = '', category = 'All', favoritesOnly = false, approvedOnly = true): Promise<Gojol[]> => {
    let query = 'SELECT * FROM gojols WHERE deleted = 0';
    const params: any[] = [];

    // Filter by approval status
    query += ' AND is_approved = ?';
    params.push(approvedOnly ? 1 : 0);

    if (favoritesOnly) {
      query += ' AND is_favorite = 1';
    }

    if (category && category !== 'All') {
      query += ' AND category = ?';
      params.push(category);
    }

    if (search.trim()) {
      query += ' AND (title LIKE ? OR artist LIKE ? OR content LIKE ?)';
      const likeParam = `%${search}%`;
      params.push(likeParam, likeParam, likeParam);
    }

    query += ' ORDER BY created_at DESC';

    const results = await db.getAllAsync<Gojol>(query, params);
    return results;
  }, [db]);

  const getGojolById = useCallback(async (id: number): Promise<Gojol | null> => {
    const result = await db.getFirstAsync<Gojol>('SELECT * FROM gojols WHERE id = ? AND deleted = 0', [id]);
    return result;
  }, [db]);

  const addGojol = useCallback(async (gojol: GojolInput): Promise<void> => {
    const now = new Date().toISOString();
    // Default to approved if added in admin mode, else pending
    const approvedVal = isAdmin ? 1 : 0;
    await db.runAsync(
      'INSERT INTO gojols (title, artist, category, content, is_favorite, is_approved, created_at, updated_at, synced, deleted) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 0, 0)',
      [gojol.title, gojol.artist || null, gojol.category, gojol.content, approvedVal, now, now]
    );
    refreshDb();
    syncData(); // Attempt background sync
  }, [db, refreshDb, syncData, isAdmin]);

  const updateGojol = useCallback(async (id: number, gojol: Partial<GojolInput>): Promise<void> => {
    const fieldsToUpdate: string[] = [];
    const params: any[] = [];

    if (gojol.title !== undefined) {
      fieldsToUpdate.push('title = ?');
      params.push(gojol.title);
    }
    if (gojol.artist !== undefined) {
      fieldsToUpdate.push('artist = ?');
      params.push(gojol.artist || null);
    }
    if (gojol.category !== undefined) {
      fieldsToUpdate.push('category = ?');
      params.push(gojol.category);
    }
    if (gojol.content !== undefined) {
      fieldsToUpdate.push('content = ?');
      params.push(gojol.content);
    }

    if (fieldsToUpdate.length === 0) return;

    // Add metadata for sync
    fieldsToUpdate.push('synced = 0');
    fieldsToUpdate.push('updated_at = ?');
    params.push(new Date().toISOString());

    params.push(id);
    await db.runAsync(
      `UPDATE gojols SET ${fieldsToUpdate.join(', ')} WHERE id = ?`,
      params
    );
    refreshDb();
    syncData(); // Attempt background sync
  }, [db, refreshDb, syncData]);

  const deleteGojol = useCallback(async (id: number): Promise<void> => {
    // Soft delete locally, so we can delete from Supabase on next sync
    await db.runAsync(
      'UPDATE gojols SET deleted = 1, synced = 0, updated_at = ? WHERE id = ?',
      [new Date().toISOString(), id]
    );
    refreshDb();
    syncData(); // Attempt background sync
  }, [db, refreshDb, syncData]);

  const toggleFavorite = useCallback(async (id: number, isFavorite: boolean): Promise<void> => {
    const favValue = isFavorite ? 1 : 0;
    // Keep favorites local per device so one user's favorite doesn't affect everyone
    await db.runAsync(
      'UPDATE gojols SET is_favorite = ? WHERE id = ?',
      [favValue, id]
    );
    refreshDb();
  }, [db, refreshDb]);

  const approveGojol = useCallback(async (id: number): Promise<void> => {
    await db.runAsync(
      'UPDATE gojols SET is_approved = 1, synced = 0, updated_at = ? WHERE id = ?',
      [new Date().toISOString(), id]
    );
    refreshDb();
    syncData(); // Sync to cloud
  }, [db, refreshDb, syncData]);

  const exportDatabase = useCallback(async (): Promise<string> => {
    const all = await db.getAllAsync<Gojol>('SELECT * FROM gojols WHERE deleted = 0');
    return JSON.stringify(all, null, 2);
  }, [db]);

  const importDatabase = useCallback(async (jsonString: string): Promise<{ success: boolean; count: number }> => {
    try {
      const parsed = JSON.parse(jsonString);
      if (!Array.isArray(parsed)) {
        throw new Error("Backup file must contain an array of gojols.");
      }

      console.log(`Importing ${parsed.length} gojols...`);
      let count = 0;
      
      for (const item of parsed) {
        if (!item.title || !item.content) continue; // Basic validation
        
        const now = new Date().toISOString();
        const favVal = item.is_favorite ? 1 : 0;
        const appVal = item.is_approved ? 1 : 0;

        let exists = false;
        if (item.id) {
          const localItem = await db.getFirstAsync<{ id: number }>('SELECT id FROM gojols WHERE id = ?', [item.id]);
          exists = !!localItem;
        }

        if (exists && item.id) {
          // Update
          await db.runAsync(
            'UPDATE gojols SET title = ?, artist = ?, category = ?, content = ?, is_favorite = ?, is_approved = ?, updated_at = ?, synced = 0, deleted = 0 WHERE id = ?',
            [item.title, item.artist || null, item.category || 'General', item.content, favVal, appVal, now, item.id]
          );
        } else {
          // Insert
          await db.runAsync(
            'INSERT INTO gojols (title, artist, category, content, is_favorite, is_approved, created_at, updated_at, synced, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)',
            [item.title, item.artist || null, item.category || 'General', item.content, favVal, appVal, item.created_at || now, now]
          );
        }
        count++;
      }
      
      refreshDb();
      syncData(); // Trigger background sync to upload imported items to Supabase
      return { success: true, count };
    } catch (e) {
      console.error("Failed to import database:", e);
      throw e;
    }
  }, [db, refreshDb, syncData]);

  return (
    <GojolContext.Provider value={{
      refreshKey,
      refreshDb,
      getGojols,
      getGojolById,
      addGojol,
      updateGojol,
      deleteGojol,
      toggleFavorite,
      approveGojol,
      isAdmin,
      authenticateAdmin,
      logoutAdmin,
      isSyncing,
      syncError,
      syncData,
      exportDatabase,
      importDatabase
    }}>
      {children}
    </GojolContext.Provider>
  );
}

export function GojolDatabaseProvider({ children }: { children: React.ReactNode }) {
  return (
    <SQLiteProvider databaseName="gojols.db" onInit={initializeDatabase}>
      <GojolProviderInner>{children}</GojolProviderInner>
    </SQLiteProvider>
  );
}

export function useGojolDb() {
  const context = useContext(GojolContext);
  if (!context) {
    throw new Error('useGojolDb must be used within a GojolDatabaseProvider');
  }
  return context;
}
