// ── Arrangement persistence (audit R4, decision D4) ──
// The working arrangement autosaves to IndexedDB (db "ain-studio", store "docs",
// key "arrangement"). It used to be one JSON string in localStorage whose quota
// errors were swallowed — a big session silently stopped saving.
//
// Save FSM (docs/refactor/03-STATE-MACHINES.md §16):
//   hydrating → clean ⇄ dirty → saving → clean | failed;  failed → saving (retry / next edit)
// · `hydrating`: boot read in flight; writes are held so an early save can't
//   overwrite the stored doc with the in-memory boot copy.
// · edits during `saving` mark dirty again and trigger one more save afterward.
// · `failed` is never silent: status + error go to the UI (AutosaveBanner).
//
// Legacy: the boot copy still comes from localStorage (sync, so first paint is
// unchanged). If IndexedDB holds a doc it wins. The legacy key is removed only
// after the doc that CAME FROM it has been saved to IndexedDB — never just because
// some save succeeded (another tab running the old build may still write it).

import type { Arrangement } from "./arrangement";

export type SaveStatus = "hydrating" | "clean" | "dirty" | "saving" | "failed";

const DB = "ain-studio";
const STORE = "docs";
const KEY = "arrangement";
const LEGACY_LS = "ain-arrangement";
const DEBOUNCE_MS = 400;

let _db: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (_db) return _db;
  _db = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    req.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
  _db.catch(() => {
    _db = null; // allow a later retry to reopen
  });
  return _db;
}

async function idbGet(): Promise<Arrangement | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(KEY);
    req.onsuccess = () => {
      const v = req.result as { doc?: Arrangement } | undefined;
      resolve(v?.doc && Array.isArray(v.doc.tracks) ? v.doc : null);
    };
    req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
  });
}

// resolves only when the transaction COMMITS (quota errors surface as abort)
async function idbPut(doc: Arrangement): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    // put() structured-clones synchronously, so later edits can't leak into this write
    tx.objectStore(STORE).put({ doc, savedAt: Date.now() }, KEY);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("save aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("save failed"));
  });
}

function describe(e: unknown): string {
  if (e instanceof DOMException && e.name === "QuotaExceededError")
    return "browser storage is full";
  if (e instanceof Error) return e.message;
  return String(e);
}

export class ArrangementPersistence {
  status: SaveStatus = "hydrating";
  error: string | null = null;
  private timer: ReturnType<typeof setTimeout> | 0 = 0;
  private dirtyDuringHydrate = false;
  private resaveAfter = false;
  // the boot copy came from legacy localStorage and still needs moving to IndexedDB.
  // Captured synchronously at construction, i.e. at the same moment as the boot read.
  private legacyPending = hasLegacy();

  constructor(
    private getDoc: () => Arrangement,
    private onChange: () => void,
  ) {}

  private set(s: SaveStatus, error: string | null = this.error) {
    if (this.status === s && this.error === error) return;
    this.status = s;
    this.error = error;
    this.onChange();
  }

  /**
   * Boot read. Calls `apply(doc)` with the stored doc only if nothing was edited
   * since boot (edits in that window win and are saved over it).
   */
  async hydrate(apply: (doc: Arrangement) => void): Promise<void> {
    let stored: Arrangement | null = null;
    try {
      stored = await idbGet();
    } catch (e) {
      console.warn("[persist] arrangement read failed", e);
    }
    if (stored && !this.dirtyDuringHydrate) {
      apply(stored);
      // IndexedDB already holds the source of truth; the legacy boot copy is stale
      // and is NOT deleted here (another tab on the old build may still need it)
      this.legacyPending = false;
    }
    if (this.dirtyDuringHydrate || (!stored && this.legacyPending)) {
      // edited during hydration, or a legacy localStorage doc to migrate
      this.set("dirty", null);
      this.schedule(0);
    } else {
      this.set("clean", null);
    }
  }

  /** an edit happened — debounce a save */
  markDirty() {
    if (this.status === "hydrating") {
      this.dirtyDuringHydrate = true;
      return;
    }
    if (this.status === "saving") {
      this.resaveAfter = true;
      return;
    }
    // from failed we keep trying on each edit — the banner stays until a save lands
    if (this.status !== "failed") this.set("dirty");
    this.schedule(DEBOUNCE_MS);
  }

  /** user-initiated retry from the failure banner */
  retry() {
    if (this.status !== "failed") return;
    this.schedule(0);
  }

  /** write now (page hiding); best effort, no debounce */
  flush() {
    if (this.status === "dirty" || this.timer) this.schedule(0);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = 0;
      void this.save();
    }, ms);
  }

  private async save() {
    if (this.status === "saving" || this.status === "hydrating") {
      this.resaveAfter = true;
      return;
    }
    this.resaveAfter = false;
    this.set("saving");
    try {
      await idbPut(this.getDoc());
      if (this.legacyPending) {
        // the doc just committed descends from the legacy boot copy → migration done
        this.legacyPending = false;
        try {
          localStorage.removeItem(LEGACY_LS);
        } catch {
          /* fine */
        }
      }
      if (this.resaveAfter) {
        this.resaveAfter = false;
        this.set("dirty", null);
        this.schedule(DEBOUNCE_MS);
      } else {
        this.set("clean", null);
      }
    } catch (e) {
      console.warn("[persist] arrangement save failed", e);
      this.resaveAfter = false;
      this.set("failed", describe(e));
    }
  }
}

function hasLegacy(): boolean {
  try {
    return localStorage.getItem(LEGACY_LS) != null;
  } catch {
    return false;
  }
}
