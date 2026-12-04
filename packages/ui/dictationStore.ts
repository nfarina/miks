/**
 * Dictations kept on this device, a chunk at a time as they're recorded, until
 * they've become words: a reload, the app being updated or the daemon failing
 * them leaves them here, to be tried again or saved (`useDictation`). In
 * IndexedDB, the one storage a page has that holds audio of any length.
 */

/** One that hasn't become words yet. */
export type KeptDictation = {
  id: string;
  mime: string;
  /** The tab it was recorded in (`Tab.key`). */
  tabKey: string;
  /** When it started, ms. */
  created: number;
  /** How long it is, once stopped (one a reload cut short has none). */
  seconds?: number;
};

/** How long one is kept that never became words. */
const KEEP_DAYS = 30;

const listeners = new Set<() => void>();
let opening: Promise<IDBDatabase | null> | undefined;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    // Never held up by it: a dictation still goes, from memory.
    setTimeout(() => resolve(null), 3000);
    try {
      const request = indexedDB.open("miks-dictation", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("dictations", { keyPath: "id" });
        request.result.createObjectStore("chunks");
      };
      request.onsuccess = () => resolve(request.result);
      // Without it (a private window, say), dictation works as before, in memory.
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

/** Runs `work` in a transaction, resolving once it's written (or with undefined if there's no store). */
async function transact<T>(mode: IDBTransactionMode, work: (dictations: IDBObjectStore, chunks: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(["dictations", "chunks"], mode);
    const request = work(transaction.objectStore("dictations"), transaction.objectStore("chunks"));
    transaction.oncomplete = () => resolve(request ? request.result : undefined);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function changed() {
  for (const listener of listeners) listener();
}

export function onKeptDictations(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function keepDictation(dictation: KeptDictation) {
  await transact("readwrite", (dictations) => void dictations.put(dictation)).catch(() => {});
}

/** Its next chunk, `index` counting from 0. */
export async function keepChunk(id: string, index: number, chunk: Blob) {
  await transact("readwrite", (_, chunks) => void chunks.put(chunk, [id, index])).catch(() => {});
}

/** Stopped: how long it is. */
export async function finishDictation(dictation: KeptDictation, seconds: number) {
  await keepDictation({ ...dictation, seconds });
  changed();
}

/** Every one kept, newest first, clearing out the oldest. */
export async function keptDictations(): Promise<KeptDictation[]> {
  const all = ((await transact("readonly", (dictations) => dictations.getAll()).catch(() => undefined)) ?? []) as KeptDictation[];
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const old of all.filter((dictation) => dictation.created < cutoff)) void forgetDictation(old.id);
  return all.filter((dictation) => dictation.created >= cutoff).sort((a, b) => b.created - a.created);
}

/** Its audio, the chunks in order. */
export async function dictationAudio(dictation: KeptDictation): Promise<Blob> {
  const range = IDBKeyRange.bound([dictation.id, 0], [dictation.id, Infinity]);
  const chunks = ((await transact("readonly", (_, chunks) => chunks.getAll(range))) ?? []) as Blob[];
  return new Blob(chunks, { type: dictation.mime });
}

export async function forgetDictation(id: string) {
  const range = IDBKeyRange.bound([id, 0], [id, Infinity]);
  await transact("readwrite", (dictations, chunks) => {
    dictations.delete(id);
    chunks.delete(range);
  }).catch(() => {});
  changed();
}
