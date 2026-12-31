/**
 * Read-only `fs.promises`-style adapter over a `FileSystemDirectoryHandle`
 * (File System Access API), shaped for isomorphic-git's reading operations.
 * Write operations reject with EROFS — Time Tracer never mutates a repo.
 *
 * `.git/objects/` is content-addressed: an object never changes, it can only
 * move to another file. So what is known of the files in there stays true until
 * the next {@link FsLike.refresh}: which there are, which are missing, and the
 * bytes of the loose objects, which isomorphic-git reads anew on every access.
 */

export interface FsLike {
  readonly promises: {
    readFile(path: string, options?: unknown): Promise<Uint8Array | string>;
    readdir(path: string): Promise<string[]>;
    stat(path: string): Promise<FsStats>;
    lstat(path: string): Promise<FsStats>;
    readlink(path: string): Promise<string>;
    writeFile(path: string, data: unknown, options?: unknown): Promise<void>;
    mkdir(path: string): Promise<void>;
    rmdir(path: string): Promise<void>;
    unlink(path: string): Promise<void>;
    rename(oldPath: string, newPath: string): Promise<void>;
    symlink(target: string, path: string): Promise<void>;
  };
  /**
   * Forgets what is known of the object files: `git gc` moves the objects into others, and a
   * program that copies or syncs the folder may still have been writing one that was read.
   * Resolves to whether a pack has changed since then, because isomorphic-git keeps those.
   * That is only told once, also when several calls ask at the same time.
   */
  refresh?(): Promise<boolean>;
}

export interface FsStats {
  type: 'file' | 'dir';
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
  gid: number;
  dev: number;
  ino: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export function makeStats(type: 'file' | 'dir', size: number, mtimeMs: number): FsStats {
  return {
    type,
    mode: type === 'dir' ? 0o40755 : 0o100644,
    size,
    mtimeMs,
    ctimeMs: mtimeMs,
    uid: 1,
    gid: 1,
    dev: 1,
    ino: 1,
    isFile: () => type === 'file',
    isDirectory: () => type === 'dir',
    isSymbolicLink: () => false,
  };
}

export function fsError(code: 'ENOENT' | 'EROFS' | 'ENOTDIR' | 'EEXIST', path: string): Error {
  const error = new Error(`${code}: ${path}`) as Error & { code: string };
  error.code = code;
  return error;
}

function splitPath(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0 && segment !== '.');
}

/** The content-addressed object store. */
const OBJECTS_DIR = '.git/objects';
/** Pack directory — excluded from the byte cache; isomorphic-git keeps its own
 * copy of every pack and pack index it has opened. */
const PACK_DIR_PREFIX = `${OBJECTS_DIR}/pack/`;
/** Loose objects above this size are not kept in the byte cache. */
const LOOSE_CACHE_MAX_FILE = 1_048_576; // 1 MB
/** Total byte budget of the loose-object cache (oldest evicted first). */
const LOOSE_CACHE_BUDGET = 64 * 1_048_576; // 64 MB

/** Whether a normalised key lies in the object store (cacheable until a refresh). */
function inObjectStore(key: string): boolean {
  return key === OBJECTS_DIR || key.startsWith(`${OBJECTS_DIR}/`);
}

/** Only a genuine "no such entry" may be cached — a directory hit as a file
 * (TypeMismatchError) or a revoked permission must stay uncached. */
function isNotFound(error: unknown): boolean {
  return (error as { name?: string }).name === 'NotFoundError';
}

/** Wraps a directory handle as the read-only fs isomorphic-git reads from. */
export function createFsaFs(root: FileSystemDirectoryHandle): FsLike {
  const dirCache = new Map<string, FileSystemDirectoryHandle>([['', root]]);
  // Ahead of every object it reads, isomorphic-git asks the disk something else in each
  // of its versions: for the loose file of an object in a pack, for the list of packs, or
  // whether the pack is still there. With the 100,000 objects of a long history, that took
  // longer than all the rest, so nothing in the object store is asked twice until a refresh.
  /** Object-store paths known to be absent. */
  const missingObjectPaths = new Set<string>();
  /** Object-store directory listings. */
  const objectListings = new Map<string, string[]>();
  /** The state of the files in `objects/pack`. */
  const packStats = new Map<string, FsStats>();
  /**
   * The files in `objects/pack` that were read, as they were at the first look: what is in use
   * is never older than that.
   */
  const packsRead = new Map<string, File>();
  /** Loose object bytes, LRU by re-insertion, capped by {@link LOOSE_CACHE_BUDGET}.
   * Callers never mutate read buffers (isomorphic-git inflates into new arrays),
   * so handing out the same instance is safe. */
  const looseBytes = new Map<string, Uint8Array>();
  let looseBytesTotal = 0;

  async function dirHandle(segments: string[]): Promise<FileSystemDirectoryHandle> {
    let handle = root;
    for (let i = 0; i < segments.length; i++) {
      const key = segments.slice(0, i + 1).join('/');
      const cached = dirCache.get(key);
      if (cached) {
        handle = cached;
        continue;
      }
      if (missingObjectPaths.has(key)) throw fsError('ENOENT', segments.join('/'));
      try {
        handle = await handle.getDirectoryHandle(segments[i]);
      } catch (error) {
        if (inObjectStore(key) && isNotFound(error)) missingObjectPaths.add(key);
        throw fsError('ENOENT', segments.join('/'));
      }
      dirCache.set(key, handle);
    }
    return handle;
  }

  async function fileOf(path: string): Promise<File> {
    const segments = splitPath(path);
    const name = segments.pop();
    if (!name) throw fsError('ENOENT', path);
    const key = segments.length > 0 ? `${segments.join('/')}/${name}` : name;
    if (missingObjectPaths.has(key)) throw fsError('ENOENT', path);
    const dir = await dirHandle(segments);
    try {
      const handle = await dir.getFileHandle(name);
      return await handle.getFile();
    } catch (error) {
      if (inObjectStore(key) && isNotFound(error)) missingObjectPaths.add(key);
      throw fsError('ENOENT', path);
    }
  }

  /** Caches the payload of a loose object, unless it is above the per-file cap. */
  function cacheLoose(key: string, bytes: Uint8Array): void {
    if (bytes.length > LOOSE_CACHE_MAX_FILE) return;
    looseBytesTotal += bytes.length - (looseBytes.get(key)?.length ?? 0); // two can ask at once
    looseBytes.set(key, bytes);
    while (looseBytesTotal > LOOSE_CACHE_BUDGET) {
      const oldest: string = looseBytes.keys().next().value!;
      looseBytesTotal -= looseBytes.get(oldest)!.length;
      looseBytes.delete(oldest);
    }
  }

  const readOnly = (path: string): never => {
    throw fsError('EROFS', path);
  };

  return {
    async refresh(): Promise<boolean> {
      missingObjectPaths.clear();
      objectListings.clear();
      packStats.clear();
      looseBytes.clear();
      looseBytesTotal = 0;

      // The date counts as well, for some programs reserve the whole size first. Git may also
      // set it, but then a pack is only loaded once more for nothing. What is gone was complete.
      const read = [...packsRead];
      const now = await Promise.all(read.map(([key, then]) => fileOf(key).catch(() => then)));
      const changed = read.filter(
        ([key, then], i) =>
          packsRead.get(key) === then &&
          (now[i].size !== then.size || now[i].lastModified !== then.lastModified),
      );
      for (const [key] of changed) packsRead.delete(key);
      return changed.length > 0;
    },
    promises: {
      async readFile(path?: string, options?: unknown): Promise<Uint8Array | string> {
        // Only to see whether it gets a promise, the library asks for nothing ahead of every
        // object. To throw an error each time took up to a quarter of all the work.
        if (path === undefined) return '';
        const key = splitPath(path).join('/');
        const encoding =
          typeof options === 'string'
            ? options
            : ((options as { encoding?: string } | undefined)?.encoding ?? null);
        let bytes = looseBytes.get(key);
        if (bytes) {
          // LRU touch: re-insertion moves the entry to the young end.
          looseBytes.delete(key);
          looseBytes.set(key, bytes);
        } else {
          const file = await fileOf(path);
          const isPack = key.startsWith(PACK_DIR_PREFIX);
          if (isPack && !packsRead.has(key)) packsRead.set(key, file);
          const buffer = await file.arrayBuffer().catch((error) => {
            // The browser speaks of permissions, also when a pack is too large for it. The
            // library mentions the size when it does not get a pack.
            throw key.endsWith('.pack') || isNotFound(error) ? fsError('ENOENT', path) : error;
          });
          bytes = new Uint8Array(buffer);
          if (!isPack && inObjectStore(key)) cacheLoose(key, bytes);
        }
        return encoding === 'utf8' ? new TextDecoder().decode(bytes) : bytes;
      },
      async readdir(path: string): Promise<string[]> {
        const key = splitPath(path).join('/');
        let names = objectListings.get(key);
        if (!names) {
          const dir = await dirHandle(splitPath(path));
          names = [];
          try {
            for await (const name of dir.keys()) names.push(name);
          } catch (error) {
            // `git gc` deletes the directories it has emptied, and their handles stay.
            throw isNotFound(error) ? fsError('ENOENT', path) : error;
          }
          if (inObjectStore(key)) objectListings.set(key, names);
        }
        return [...names];
      },
      async stat(path: string): Promise<FsStats> {
        const segments = splitPath(path);
        const key = segments.join('/');
        // The library looks for `.git` ahead of every single object it reads. Other
        // directories may give way to a file: a branch `a/b` to one that is called `a`.
        if (key === '.git' && dirCache.has('.git')) return makeStats('dir', 0, 0);
        const pack = packStats.get(key);
        if (pack) return pack;
        try {
          const file = await fileOf(path);
          const stats = makeStats('file', file.size, file.lastModified);
          if (key.startsWith(PACK_DIR_PREFIX)) packStats.set(key, stats);
          return stats;
        } catch {
          await dirHandle(segments); // throws ENOENT when absent
          return makeStats('dir', 0, 0);
        }
      },
      lstat(path: string): Promise<FsStats> {
        return this.stat(path);
      },
      async readlink(path: string): Promise<string> {
        throw fsError('ENOENT', path);
      },
      async writeFile(path: string): Promise<void> {
        readOnly(path);
      },
      async mkdir(path: string): Promise<void> {
        readOnly(path);
      },
      async rmdir(path: string): Promise<void> {
        readOnly(path);
      },
      async unlink(path: string): Promise<void> {
        readOnly(path);
      },
      async rename(oldPath: string): Promise<void> {
        readOnly(oldPath);
      },
      async symlink(_target: string, path: string): Promise<void> {
        readOnly(path);
      },
    },
  };
}
