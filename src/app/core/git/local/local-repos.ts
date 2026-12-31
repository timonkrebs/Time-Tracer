import { Injectable } from '@angular/core';

import { RepoProviderError } from '../../models';
import { FsLike, createFsaFs } from './fsa-fs';

const DB_NAME = 'time-tracer';
const STORE = 'local-repos';

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?(options?: { mode?: string }): Promise<FileSystemDirectoryHandle>;
}

/** Permission methods are not yet in the standard DOM typings. */
interface PermissionedHandle extends FileSystemDirectoryHandle {
  queryPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

/** Whether this browser can open local folders (File System Access API). */
export function supportsLocalRepos(): boolean {
  return typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

/** Whether a repository was moved or deleted. Without permission there is no telling. */
async function isGone(handle: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await handle.getDirectoryHandle('.git');
    return false;
  } catch (error) {
    return (error as { name?: string }).name === 'NotFoundError';
  }
}

/**
 * Registry of locally opened repositories: maps a repo name to the fs the
 * git provider reads from. A name stands for one folder and does not move to
 * another as long as that one is there. Directory handles are persisted in
 * IndexedDB (they survive reloads), but re-reading after a reload needs the user
 * to re-grant permission — `reconnect` does that from a user gesture.
 */
@Injectable({ providedIn: 'root' })
export class LocalRepos {
  private readonly fsByName = new Map<string, FsLike>();
  /** The folders known by name, see {@link handleFor}. */
  private readonly handles = new Map<string, FileSystemDirectoryHandle>();

  /** Registers an fs directly — the local provider reads through this. */
  register(name: string, fs: FsLike): void {
    this.fsByName.set(name, fs);
  }

  fsFor(name: string): FsLike {
    const fs = this.fsByName.get(name);
    if (!fs) {
      throw new RepoProviderError(
        `The local folder "${name}" is not connected — its permission does not survive a reload. Use "Reconnect folder" or pick it again from the start page.`,
        'disconnected',
      );
    }
    return fs;
  }

  isConnected(name: string): boolean {
    return this.fsByName.has(name);
  }

  /**
   * Opens the directory picker and registers the chosen repository, to be read
   * afresh even if it was open before. Resolves with the name it goes by (that of
   * the folder it replaces, else see {@link nameFor}), or null when the user cancelled.
   * Rejects when the folder does not contain a `.git` directory.
   */
  async pick(replaced?: string): Promise<string | null> {
    const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
    if (!picker) {
      throw new Error('This browser does not support opening local folders.');
    }
    let handle: FileSystemDirectoryHandle;
    try {
      handle = await picker.call(window, { mode: 'read' });
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') return null;
      throw error;
    }
    try {
      await handle.getDirectoryHandle('.git');
    } catch {
      throw new Error(`"${handle.name}" does not look like a git repository (no .git folder).`);
    }
    const name = replaced ?? (await this.nameFor(handle));
    this.handles.set(name, handle);
    this.fsByName.set(name, createFsaFs(handle));
    await this.persistHandle(name, handle);
    return name;
  }

  /**
   * The name a folder goes by in the URL and in the recent list: its own, or
   * numbered (`app (2)`) when that already stands for a different folder. One that
   * is gone gives its name back: the links to a folder that was moved work again
   * once it is picked at its new place.
   */
  private async nameFor(handle: FileSystemDirectoryHandle): Promise<string> {
    let ofGone: string | null = null;
    for (let n = 1; ; n++) {
      const name = n === 1 ? handle.name : `${handle.name} (${n})`;
      const known = await this.handleFor(name);
      if (!known) return ofGone ?? name;
      if (await known.isSameEntry(handle)) return name;
      if (await isGone(known)) ofGone ??= name;
    }
  }

  /**
   * Reads the persisted handle into memory ahead of a `reconnect`, so the
   * permission prompt lands within the triggering click's activation window.
   * Resolves true when there is one, so that `reconnect` could work.
   */
  async preload(name: string): Promise<boolean> {
    return (await this.handleFor(name)) !== null;
  }

  /**
   * Connects a known folder: after a page reload, re-requesting permission, or
   * once more, to read it afresh. If it is no longer where it was, the user picks
   * its new place. Must be called from a user gesture. Resolves true when reading
   * works.
   */
  async reconnect(name: string): Promise<boolean> {
    const handle: PermissionedHandle | null = await this.handleFor(name);
    if (!handle) return false;
    const query = await handle.queryPermission?.({ mode: 'read' });
    if (query !== 'granted') {
      const granted = await handle.requestPermission?.({ mode: 'read' });
      if (granted !== 'granted') return false;
    }
    if (await isGone(handle)) return (await this.pick(name)) !== null;
    this.fsByName.set(name, createFsaFs(handle));
    return true;
  }

  /**
   * The folder called `name`, as picked in this session or as stored. Kept in
   * memory, so `reconnect` from a user gesture doesn't spend its transient
   * activation awaiting the database.
   */
  private async handleFor(name: string): Promise<FileSystemDirectoryHandle | null> {
    const handle = this.handles.get(name) ?? (await this.loadHandle(name));
    if (handle) this.handles.set(name, handle);
    return handle;
  }

  private async persistHandle(name: string, handle: FileSystemDirectoryHandle): Promise<void> {
    try {
      const db = await this.openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(handle, name);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error); // after an error, too
      });
      db.close();
    } catch {
      // IndexedDB unavailable — handles simply won't survive reloads.
    }
  }

  private async loadHandle(name: string): Promise<FileSystemDirectoryHandle | null> {
    try {
      const db = await this.openDb();
      const handle = await new Promise<FileSystemDirectoryHandle | null>((resolve, reject) => {
        const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(name);
        request.onsuccess = () => resolve((request.result as FileSystemDirectoryHandle) ?? null);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return handle;
    } catch {
      return null;
    }
  }

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
}
