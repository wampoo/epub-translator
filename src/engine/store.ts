/** Saved translations, keyed by language pair + paragraph-text hash, so a run can resume any time. */
export interface TranslationStore {
  getMany(keys: string[]): Promise<Map<string, string>>;
  put(key: string, value: string): Promise<void>;
  clear(prefix: string): Promise<void>;
}

export function storeKey(source: string, target: string, hash: string) {
  return `${source}|${target}|${hash}`;
}

export class MemoryStore implements TranslationStore {
  data = new Map<string, string>();
  async getMany(keys: string[]) {
    const out = new Map<string, string>();
    for (const k of keys) {
      const v = this.data.get(k);
      if (v !== undefined) out.set(k, v);
    }
    return out;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
  async clear(prefix: string) {
    for (const k of [...this.data.keys()]) if (k.startsWith(prefix)) this.data.delete(k);
  }
}

const DB_NAME = "epub-translator";
const STORE = "translations";

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class IndexedDbStore implements TranslationStore {
  private db: Promise<IDBDatabase>;
  constructor() {
    this.db = new Promise((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }
  async getMany(keys: string[]) {
    const tx = (await this.db).transaction(STORE, "readonly").objectStore(STORE);
    const values = await Promise.all(keys.map((k) => request(tx.get(k))));
    const out = new Map<string, string>();
    keys.forEach((k, i) => values[i] !== undefined && out.set(k, values[i] as string));
    return out;
  }
  async put(key: string, value: string) {
    const tx = (await this.db).transaction(STORE, "readwrite").objectStore(STORE);
    await request(tx.put(value, key));
  }
  async clear(prefix: string) {
    const tx = (await this.db).transaction(STORE, "readwrite").objectStore(STORE);
    await request(tx.delete(IDBKeyRange.bound(prefix, prefix + "￿")));
  }
}
