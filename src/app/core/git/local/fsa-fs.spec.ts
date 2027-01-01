import { createFsaFs } from './fsa-fs';

/**
 * Fake File System Access handles with call counters, so the specs can pin
 * the session caches: loose-object bytes, `.git/objects` listings and
 * negative lookups must be served without another round trip, while
 * working-tree paths keep hitting the (mutable) real file system.
 */

const domError = (name: string): Error => Object.assign(new Error(name), { name });

class FakeFileHandle {
  getFileCalls = 0;
  constructor(
    private readonly bytes: Uint8Array,
    private readonly lastModified = 42,
  ) {}

  async getFile(): Promise<File> {
    this.getFileCalls++;
    const bytes = this.bytes;
    return {
      size: bytes.length,
      lastModified: this.lastModified,
      arrayBuffer: async () => bytes.buffer.slice(0),
    } as unknown as File;
  }
}

class FakeDirHandle {
  readonly children = new Map<string, FakeDirHandle | FakeFileHandle>();
  dirLookups = 0;
  fileLookups = 0;
  listings = 0;

  async getDirectoryHandle(name: string): Promise<FakeDirHandle> {
    this.dirLookups++;
    const entry = this.children.get(name);
    if (!entry) throw domError('NotFoundError');
    if (!(entry instanceof FakeDirHandle)) throw domError('TypeMismatchError');
    return entry;
  }

  async getFileHandle(name: string): Promise<FakeFileHandle> {
    this.fileLookups++;
    const entry = this.children.get(name);
    if (!entry) throw domError('NotFoundError');
    if (!(entry instanceof FakeFileHandle)) throw domError('TypeMismatchError');
    return entry;
  }

  async *keys(): AsyncIterableIterator<string> {
    this.listings++;
    yield* this.children.keys();
  }
}

interface TreeSpec {
  [name: string]: TreeSpec | string;
}

function makeTree(spec: TreeSpec): FakeDirHandle {
  const dir = new FakeDirHandle();
  for (const [name, value] of Object.entries(spec)) {
    dir.children.set(
      name,
      typeof value === 'string'
        ? new FakeFileHandle(new TextEncoder().encode(value))
        : makeTree(value),
    );
  }
  return dir;
}

describe('createFsaFs', () => {
  let root: FakeDirHandle;
  let fs: ReturnType<typeof createFsaFs>;

  const dir = (path: string): FakeDirHandle => {
    let handle: FakeDirHandle | FakeFileHandle = root;
    for (const segment of path.split('/')) {
      handle = (handle as FakeDirHandle).children.get(segment)!;
    }
    return handle as FakeDirHandle;
  };
  const file = (path: string): FakeFileHandle => {
    const segments = path.split('/');
    const name = segments.pop()!;
    const parent = segments.length > 0 ? dir(segments.join('/')) : root;
    return parent.children.get(name) as FakeFileHandle;
  };
  const write = (path: string, name: string, text: string, lastModified?: number): void => {
    dir(path).children.set(name, new FakeFileHandle(new TextEncoder().encode(text), lastModified));
  };

  beforeEach(() => {
    root = makeTree({
      '.git': {
        objects: {
          aa: { bbccdd: 'loose object payload' },
          pack: { 'pack-1.idx': 'idx bytes', 'pack-1.pack': 'pack bytes' },
        },
      },
      src: { 'a.ts': 'alpha' },
      'readme.md': 'hello',
    });
    fs = createFsaFs(root as unknown as FileSystemDirectoryHandle);
  });

  it('reads files as bytes, or as text with the utf8 encoding', async () => {
    const bytes = (await fs.promises.readFile('/readme.md')) as Uint8Array;
    expect(new TextDecoder().decode(bytes)).toBe('hello');
    expect(await fs.promises.readFile('/readme.md', 'utf8')).toBe('hello');
    expect(await fs.promises.readFile('/src/a.ts', { encoding: 'utf8' })).toBe('alpha');
  });

  it('lists directories and stats files, dirs and the root', async () => {
    expect((await fs.promises.readdir('/src')).sort()).toEqual(['a.ts']);
    expect((await fs.promises.stat('/readme.md')).isFile()).toBe(true);
    expect((await fs.promises.stat('/readme.md')).size).toBe(5);
    expect((await fs.promises.stat('/src')).isDirectory()).toBe(true);
    expect((await fs.promises.stat('/')).isDirectory()).toBe(true);
    await expect(fs.promises.stat('/nope')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('answers at once when the library asks for nothing, ahead of every object', async () => {
    const ask = fs.promises.readFile as () => Promise<unknown>;
    expect(await ask()).toBe('');
  });

  it('looks for `.git` once, although the library asks ahead of every object', async () => {
    await fs.promises.stat('/.git');
    const lookups = [root.dirLookups, root.fileLookups];
    expect((await fs.promises.stat('/.git')).isDirectory()).toBe(true);
    expect([root.dirLookups, root.fileLookups]).toEqual(lookups);
  });

  it('looks for a pack once, although the library asks ahead of every object in it', async () => {
    const index = '/.git/objects/pack/pack-1.idx';
    const first = await fs.promises.stat(index);
    expect([first.isFile(), first.size]).toEqual([true, 9]);
    expect(await fs.promises.stat(index)).toBe(first);
    expect(dir('.git/objects/pack').fileLookups).toBe(1);

    dir('.git/objects/pack').children.delete('pack-1.idx'); // `git gc` made another one
    await fs.refresh!();
    await expect(fs.promises.stat(index)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('finds nothing in a directory that was deleted since it was opened', async () => {
    const aa = dir('.git/objects/aa');
    await fs.promises.readFile('/.git/objects/aa/bbccdd');
    // `git gc` deletes the directories it has emptied. The errors of the browser have a number
    // for a code.
    vi.spyOn(aa, 'keys').mockImplementation(async function* () {
      throw Object.assign(domError('NotFoundError'), { code: 8 });
    });
    await expect(fs.promises.readdir('/.git/objects/aa')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lets the library explain a pack that is too large for the browser', async () => {
    const pack = '.git/objects/pack/pack-1.pack';
    const loose = '.git/objects/aa/bbccdd';
    for (const path of [pack, loose]) {
      const arrayBuffer = () => Promise.reject(domError('NotReadableError'));
      const unreadable = { size: 3e9, lastModified: 42, arrayBuffer } as unknown as File;
      vi.spyOn(file(path), 'getFile').mockResolvedValue(unreadable);
    }
    await expect(fs.promises.readFile(pack)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.promises.readFile(loose)).rejects.toMatchObject({ name: 'NotReadableError' });
  });

  it('does not find a file that is deleted while it is read', async () => {
    const index = '.git/objects/pack/pack-1.idx';
    const arrayBuffer = () => Promise.reject(domError('NotFoundError'));
    const deleted = { size: 9, lastModified: 42, arrayBuffer } as unknown as File;
    vi.spyOn(file(index), 'getFile').mockResolvedValue(deleted);
    await expect(fs.promises.readFile(index)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sees when a file has taken the place of a directory', async () => {
    const heads = makeTree({ feature: { login: 'c1' } }); // a branch called feature/login
    dir('.git').children.set('heads', heads);
    expect(await fs.promises.readdir('/.git/heads/feature')).toEqual(['login']);

    heads.children.set('feature', makeTree({ feature: 'c2' }).children.get('feature')!);
    expect((await fs.promises.stat('/.git/heads/feature')).isFile()).toBe(true);
  });

  it('rejects every write with EROFS', async () => {
    await expect(fs.promises.writeFile('/x', 'y')).rejects.toMatchObject({ code: 'EROFS' });
    await expect(fs.promises.mkdir('/d')).rejects.toMatchObject({ code: 'EROFS' });
    await expect(fs.promises.unlink('/readme.md')).rejects.toMatchObject({ code: 'EROFS' });
  });

  it('serves repeated loose-object reads from the byte cache', async () => {
    const first = (await fs.promises.readFile('/.git/objects/aa/bbccdd')) as Uint8Array;
    const second = (await fs.promises.readFile('/.git/objects/aa/bbccdd')) as Uint8Array;
    expect(new TextDecoder().decode(second)).toBe('loose object payload');
    expect(second).toEqual(first);
    // One handle lookup and one payload fetch — the second read is memory only.
    expect(dir('.git/objects/aa').fileLookups).toBe(1);
    expect(file('.git/objects/aa/bbccdd').getFileCalls).toBe(1);
  });

  it('makes room for new loose objects, also after some were read twice at the same time', async () => {
    const megabyte = new FakeFileHandle(new Uint8Array(1_048_576));
    for (let n = 0; n < 80; n++) {
      dir('.git/objects/aa').children.set(`${n}`, megabyte);
      const read = () => fs.promises.readFile(`/.git/objects/aa/${n}`);
      await Promise.all([read(), read()]);
    }
    const before = megabyte.getFileCalls;
    await fs.promises.readFile('/.git/objects/aa/79');
    await fs.promises.readFile('/.git/objects/aa/16'); // the budget is 64 MB
    expect(megabyte.getFileCalls).toBe(before);
    await fs.promises.readFile('/.git/objects/aa/15');
    expect(megabyte.getFileCalls).toBe(before + 1);
  });

  it('does not byte-cache large loose objects', async () => {
    const large = new FakeFileHandle(new Uint8Array(1_048_577));
    dir('.git/objects/aa').children.set('large', large);
    await fs.promises.readFile('/.git/objects/aa/large');
    await fs.promises.readFile('/.git/objects/aa/large');
    expect(large.getFileCalls).toBe(2);
  });

  it('does not byte-cache working-tree files (they are not content-addressed)', async () => {
    await fs.promises.readFile('/readme.md');
    await fs.promises.readFile('/readme.md');
    expect(file('readme.md').getFileCalls).toBe(2);
  });

  it('does not byte-cache pack-directory files (isomorphic-git caches those itself)', async () => {
    await fs.promises.readFile('/.git/objects/pack/pack-1.idx');
    await fs.promises.readFile('/.git/objects/pack/pack-1.idx');
    expect(file('.git/objects/pack/pack-1.idx').getFileCalls).toBe(2);
  });

  it('caches object-store listings but re-lists working-tree directories', async () => {
    await fs.promises.readdir('/.git/objects/pack');
    const names = await fs.promises.readdir('/.git/objects/pack');
    expect(names.sort()).toEqual(['pack-1.idx', 'pack-1.pack']);
    expect(dir('.git/objects/pack').listings).toBe(1);

    await fs.promises.readdir('/src');
    await fs.promises.readdir('/src');
    expect(dir('src').listings).toBe(2);
  });

  it('negative-caches missing object-store lookups (the per-object loose probe)', async () => {
    // A fan-out directory that does not exist: probed once, then remembered.
    await expect(fs.promises.readFile('/.git/objects/ff/0011')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.promises.readFile('/.git/objects/ff/0011')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(dir('.git/objects').dirLookups).toBe(1);

    // A missing file inside an existing fan-out directory: probed once too.
    await expect(fs.promises.readFile('/.git/objects/aa/nope')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.promises.readFile('/.git/objects/aa/nope')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(dir('.git/objects/aa').fileLookups).toBe(1);
  });

  it('looks for object files again after a refresh (git gc moves the objects)', async () => {
    await expect(fs.promises.readFile('/.git/objects/ff/0011')).rejects.toThrow();
    await fs.promises.readdir('/.git/objects/pack');

    dir('.git/objects').children.set('ff', makeTree({ '0011': 'appeared' }));
    dir('.git/objects/pack').children.set('pack-2.idx', file('.git/objects/pack/pack-1.idx'));
    await fs.refresh!();

    expect(await fs.promises.readFile('/.git/objects/ff/0011', 'utf8')).toBe('appeared');
    expect(await fs.promises.readdir('/.git/objects/pack')).toContain('pack-2.idx');
  });

  // Unlike git, a program that copies or syncs a folder may write a file in place.
  it('reads a loose object anew after a refresh, for it may have been incomplete', async () => {
    const path = '/.git/objects/aa/bbccdd';
    await fs.promises.readFile(path);
    write('.git/objects/aa', 'bbccdd', 'the whole of it');
    expect(await fs.promises.readFile(path, 'utf8')).toBe('loose object payload');
    await fs.refresh!();
    expect(await fs.promises.readFile(path, 'utf8')).toBe('the whole of it');
  });

  it('tells at a refresh whether a pack was incomplete when it was read', async () => {
    const pack = '.git/objects/pack';
    const index = `/${pack}/pack-1.idx`;
    await fs.promises.readFile(index);
    write(pack, 'pack-1.pack', 'was not read'); // so nothing is known of it
    expect(await fs.refresh!()).toBe(false);

    write(pack, 'pack-1.idx', 'idx bytes, all of them');
    expect(await fs.refresh!()).toBe(true);
    expect(await fs.refresh!()).toBe(false); // it was told

    await fs.promises.readFile(index);
    write(pack, 'pack-1.idx', 'idx bytes, all of THEM', 43); // some programs reserve the space
    expect(await fs.refresh!()).toBe(true);

    await fs.promises.readFile(index);
    dir(pack).children.delete('pack-1.idx'); // what `git gc` deletes was complete
    expect(await fs.refresh!()).toBe(false);
  });

  // The page asks for many things at once.
  it.each(['first', 'last'])(
    'tells whether a pack was incomplete for any of two reads, that one being done %s',
    async (when) => {
      const pack = '.git/objects/pack';
      const index = `/${pack}/pack-1.idx`;
      const { size, lastModified } = await file(index.slice(1)).getFile();
      let arrive!: (bytes: ArrayBuffer) => void;
      const arrayBuffer = () => new Promise<ArrayBuffer>((resolve) => (arrive = resolve));
      const slow = { size, lastModified, arrayBuffer } as unknown as File;
      vi.spyOn(file(index.slice(1)), 'getFile').mockResolvedValue(slow);

      const incomplete = fs.promises.readFile(index);
      await vi.waitFor(() => expect(arrive).toBeDefined());
      if (when === 'first') arrive(new ArrayBuffer(size));
      if (when === 'first') await incomplete;
      write(pack, 'pack-1.idx', 'idx bytes, all of them');
      await fs.promises.readFile(index);
      if (when === 'last') arrive(new ArrayBuffer(size));
      await incomplete;
      expect(await fs.refresh!()).toBe(true);
    },
  );

  it('keeps retrying missing working-tree paths (no negative cache outside .git/objects)', async () => {
    await expect(fs.promises.readFile('/missing.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.promises.readFile('/missing.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(root.fileLookups).toBe(2);
  });

  it('does not mark an object-store directory missing when probed as a file', async () => {
    // `stat` probes the file shape first — a TypeMismatch must not poison the
    // directory for later reads.
    expect((await fs.promises.stat('/.git/objects/aa')).isDirectory()).toBe(true);
    const bytes = (await fs.promises.readFile('/.git/objects/aa/bbccdd')) as Uint8Array;
    expect(new TextDecoder().decode(bytes)).toBe('loose object payload');
  });
});
