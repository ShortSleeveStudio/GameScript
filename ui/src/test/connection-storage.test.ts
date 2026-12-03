import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LS_KEY_SETTINGS_DB_CONNECTION_CONFIG, LS_KEY_SETTINGS_DB_TYPE } from '$lib/constants/local-storage.js';
import { getSavedConnectionConfig } from '$lib/stores/connection.js';

/** In-memory localStorage, and the window global the IDE sets the project key on. */
const globals = globalThis as unknown as { localStorage?: Storage; window?: { gamescriptWorkspace?: string } };
let store: Map<string, string>;

function useProject(key: string | undefined): void {
  globals.window = { gamescriptWorkspace: key };
}

beforeEach(() => {
  store = new Map();
  globals.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
});

afterEach(() => {
  delete globals.localStorage;
  delete globals.window;
});

describe('saved database connection', () => {
  it('is kept per project, and the old shared one goes to the first project opened', () => {
    // Saved before connections were kept per project
    store.set(LS_KEY_SETTINGS_DB_TYPE, 'sqlite');
    store.set(LS_KEY_SETTINGS_DB_CONNECTION_CONFIG, JSON.stringify({ type: 'sqlite', filepath: 'a/game.db' }));

    useProject('aaaa');
    expect(getSavedConnectionConfig()).toEqual({ type: 'sqlite', filepath: 'a/game.db' });
    expect(store.has(LS_KEY_SETTINGS_DB_TYPE)).toBe(false);
    expect(store.get(`${LS_KEY_SETTINGS_DB_TYPE}:aaaa`)).toBe('sqlite');

    // Another project does not reconnect to the first one's database
    useProject('bbbb');
    expect(getSavedConnectionConfig()).toBeNull();

    useProject('aaaa');
    expect(getSavedConnectionConfig()?.filepath).toBe('a/game.db');
  });

  it('uses the shared entry when the IDE gives no project key', () => {
    store.set(LS_KEY_SETTINGS_DB_TYPE, 'sqlite');
    store.set(LS_KEY_SETTINGS_DB_CONNECTION_CONFIG, JSON.stringify({ type: 'sqlite', filepath: 'x.db' }));
    useProject(undefined);
    expect(getSavedConnectionConfig()?.filepath).toBe('x.db');
    expect(store.has(LS_KEY_SETTINGS_DB_TYPE)).toBe(true);
  });
});
