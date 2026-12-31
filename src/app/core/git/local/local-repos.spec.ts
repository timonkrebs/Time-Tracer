import { TestBed } from '@angular/core/testing';

import { RepoProviderError } from '../../models';
import { FsLike } from './fsa-fs';
import { LocalRepos } from './local-repos';

describe('LocalRepos', () => {
  let repos: LocalRepos;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    repos = TestBed.inject(LocalRepos);
  });

  it('serves a registered fs and reports it connected', () => {
    const fs = {} as FsLike;
    repos.register('memoizr', fs);
    expect(repos.isConnected('memoizr')).toBe(true);
    expect(repos.fsFor('memoizr')).toBe(fs);
  });

  it('throws a disconnected error for an unregistered folder', () => {
    expect(repos.isConnected('gone')).toBe(false);
    try {
      repos.fsFor('gone');
      expect.unreachable('fsFor should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(RepoProviderError);
      expect((error as RepoProviderError).kind).toBe('disconnected');
      expect((error as RepoProviderError).message).toContain('Reconnect folder');
    }
  });

  it('resolves reconnect to false when no handle is stored', async () => {
    // jsdom has no IndexedDB, which doubles as the storage-unavailable path.
    await expect(repos.reconnect('memoizr')).resolves.toBe(false);
    await expect(repos.preload('memoizr')).resolves.toBe(false);
  });

  describe('picking folders', () => {
    /** A folder on disk; every pick of it yields a new handle, as in the browser. */
    class FakeFolder {
      /** Why it cannot be read: `NotFoundError` once it was moved or deleted. */
      failure: string | null = null;

      constructor(readonly name: string) {}

      handle(): FileSystemDirectoryHandle {
        const handle = {
          name: this.name,
          folder: this,
          getDirectoryHandle: async () => {
            if (this.failure) throw new DOMException('', this.failure);
            return handle;
          },
          isSameEntry: async (other: { folder: FakeFolder }) => other.folder === this,
          queryPermission: async () => 'granted',
        };
        return handle as unknown as FileSystemDirectoryHandle;
      }
    }

    const pickerWindow = window as unknown as { showDirectoryPicker?: () => Promise<unknown> };
    const pick = (folder: FakeFolder): Promise<string | null> => {
      pickerWindow.showDirectoryPicker = async () => folder.handle();
      return repos.pick();
    };

    /** The part of IndexedDB in use here, answering from `stored`. A full disk aborts. */
    function stubDatabase(stored: Map<string, unknown>, isFull = false): void {
      const answer = (result: unknown): object => {
        const request: { result: unknown; onsuccess?: () => void } = { result };
        setTimeout(() => request.onsuccess?.());
        return request;
      };
      const objectStore = () => ({
        get: (name: string) => answer(stored.get(name)),
        put: (handle: unknown, name: string) => stored.set(name, handle),
      });
      const transaction = (): object => {
        const tx: { objectStore: object; oncomplete?: () => void; onabort?: () => void } = {
          objectStore,
        };
        setTimeout(() => (isFull ? tx.onabort : tx.oncomplete)?.());
        return tx;
      };
      vi.stubGlobal('indexedDB', { open: () => answer({ transaction, close: () => {} }) });
    }

    afterEach(() => {
      delete pickerWindow.showDirectoryPicker;
      vi.unstubAllGlobals();
    });

    it('goes by the name of the folder', async () => {
      await expect(pick(new FakeFolder('app'))).resolves.toBe('app');
      expect(repos.isConnected('app')).toBe(true);
    });

    it('stores a folder before it opens it, so that its address works after a reload', async () => {
      const stored = new Map<string, unknown>();
      stubDatabase(stored);
      await pick(new FakeFolder('app'));
      expect([...stored.keys()]).toEqual(['app']);
    });

    it('opens a folder that it cannot store for lack of space', async () => {
      stubDatabase(new Map(), true);
      await expect(pick(new FakeFolder('app'))).resolves.toBe('app');
      expect(repos.isConnected('app')).toBe(true);
    });

    it('keeps folders of the same name apart', async () => {
      const [mine, yours, third] = [1, 2, 3].map(() => new FakeFolder('app'));
      await expect(pick(mine)).resolves.toBe('app');
      const fs = repos.fsFor('app');

      await expect(pick(yours)).resolves.toBe('app (2)');
      await expect(pick(third)).resolves.toBe('app (3)');
      expect(repos.fsFor('app')).toBe(fs); // still the first one

      await expect(pick(yours)).resolves.toBe('app (2)');
      await expect(pick(mine)).resolves.toBe('app');
    });

    it('gives a folder that was moved its name back when it is picked at the new place', async () => {
      const old = new FakeFolder('app');
      await pick(old);

      old.failure = 'NotAllowedError'; // it may well be there
      await expect(pick(new FakeFolder('app'))).resolves.toBe('app (2)');
      old.failure = 'NotFoundError';
      await expect(pick(new FakeFolder('app'))).resolves.toBe('app');
    });

    it('keeps the name of a folder when the first one of that name is gone', async () => {
      const [first, second] = [new FakeFolder('app'), new FakeFolder('app')];
      await pick(first);
      await pick(second);
      first.failure = 'NotFoundError';

      await expect(pick(second)).resolves.toBe('app (2)');
      second.failure = 'NotFoundError';
      await expect(pick(new FakeFolder('app'))).resolves.toBe('app');
    });

    it('asks where a folder is now that was moved, and keeps its name', async () => {
      const [old, moved] = [new FakeFolder('app'), new FakeFolder('renamed')];
      await pick(old);
      const before = repos.fsFor('app');
      old.failure = 'NotFoundError';

      pickerWindow.showDirectoryPicker = async () => {
        throw new DOMException('', 'AbortError'); // cancelled
      };
      await expect(repos.reconnect('app')).resolves.toBe(false);
      pickerWindow.showDirectoryPicker = async () => moved.handle();
      await expect(repos.reconnect('app')).resolves.toBe(true);
      expect(repos.fsFor('app')).not.toBe(before);
      expect(repos.isConnected('renamed')).toBe(false);
    });

    it('reads a folder afresh when it is picked again', async () => {
      const folder = new FakeFolder('app');
      await pick(folder);
      const before = repos.fsFor('app');
      await pick(folder);
      expect(repos.fsFor('app')).not.toBe(before); // everything cached hangs on this object
    });

    it('reconnects a picked folder without the database, and reads it afresh', async () => {
      await pick(new FakeFolder('app'));
      const before = repos.fsFor('app');
      await expect(repos.reconnect('app')).resolves.toBe(true);
      expect(repos.fsFor('app')).not.toBe(before);
    });

    it('leaves the folders of earlier visits their names and handles', async () => {
      const [mine, yours] = [new FakeFolder('app'), new FakeFolder('app')];
      const stored = new Map<string, unknown>([['app', mine.handle()]]);
      stubDatabase(stored);
      await expect(pick(yours)).resolves.toBe('app (2)');
      await vi.waitFor(() => expect([...stored.keys()]).toEqual(['app', 'app (2)']));

      TestBed.resetTestingModule(); // as a page reload: only the database is left
      repos = TestBed.inject(LocalRepos);
      await expect(repos.reconnect('app')).resolves.toBe(true);
      await expect(pick(yours)).resolves.toBe('app (2)');
      await expect(pick(mine)).resolves.toBe('app');
    });
  });
});
