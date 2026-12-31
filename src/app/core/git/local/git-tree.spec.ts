import git from 'isomorphic-git';

import { parseTree } from './git-tree';
import { createMemFs } from './mem-fs';

const OID = 'ce013625030ba8dba906f756967f9e9ca394464a';

/** A tree object. A name can also be given in bytes, for not all names are UTF-8. */
function treeOf(...entries: readonly (readonly [mode: string, name: string | number[]])[]) {
  const text = new TextEncoder();
  const id = OID.match(/../g)!.map((hex) => parseInt(hex, 16));
  return Uint8Array.from(
    entries.flatMap(([mode, name]) => [
      ...text.encode(`${mode} `),
      ...(typeof name === 'string' ? text.encode(name) : name),
      0,
      ...id,
    ]),
  );
}

describe('parseTree', () => {
  it('reads what the library reads, in the same order', async () => {
    const fs = createMemFs();
    await git.init({ fs, dir: '/' });
    const names = ['a', 'a-b', 'a.b', 'a0', 'B', 'Übungen', '日本語.txt', '👍', 'with a blank'];
    const kinds = [
      ['100644', 'blob'],
      ['100755', 'blob'],
      ['120000', 'blob'],
      ['040000', 'tree'],
      ['160000', 'commit'],
    ] as const;
    const tree = names.map((path, i) => {
      const [mode, type] = kinds[i % kinds.length];
      return { mode, path, type, oid: i.toString(16).padStart(40, `${i}0`) };
    });
    const oid = await git.writeTree({ fs, dir: '/', tree });

    const expected = (await git.readTree({ fs, dir: '/', oid })).tree;
    const { object } = await git.readObject({ fs, dir: '/', oid, format: 'content' });
    expect(expected).toHaveLength(names.length);
    expect(parseTree(object as Uint8Array)).toEqual(
      expected.map(({ path, oid, type }) => ({ path, oid, type })),
    );
  });

  // Git takes all of them. The library refuses the whole tree.
  it.each([
    ['100644', '...', 'blob'],
    ['100644', ' ', 'blob'],
    ['100644', 'dev\\x2ddisk.swap', 'blob'],
    ['40000', 'GIT~2', 'tree'],
    ['100664', 'written by an early version of git', 'blob'],
    ['040000', 'written by another program', 'tree'],
  ])('reads an entry with the mode %s and the name "%s"', (mode, path, type) => {
    expect(parseTree(treeOf([mode, path]))).toEqual([{ path, oid: OID, type }]);
  });

  it('writes a name that is not UTF-8 like git, so that no two of them look the same', () => {
    const data = [0xca, 0xfd, 0xbe, 0xdd, 0x2e, 0x74, 0x78, 0x74]; // Chinese, in GBK
    const tools = [0xb9, 0xa4, 0xbe, 0xdf, 0x2e, 0x74, 0x78, 0x74];
    const paths = parseTree(treeOf(['100644', data], ['100644', tools])).map(({ path }) => path);
    expect(paths).toEqual(['\\271\\244\\276\\337.txt', '\\312\\375\\276\\335.txt']);
  });

  it('doubles a backslash in such a name, for in Shift-JIS it is part of many characters', () => {
    const plan = [0x97, 0x5c, 0x32, 0x32, 0x32]; // 予222
    const storm = [0x97, 0x92]; // 嵐
    const paths = parseTree(treeOf(['100644', plan], ['100644', storm])).map(({ path }) => path);
    expect(paths).toEqual(['\\227\\222', '\\227\\\\222']);
  });

  it('gives no two names the same text, not even one that looks like the bytes of another', () => {
    // In UTF-8, C3 BF is one character, and FF is none.
    const bytes = [0x5c, 0x33, 0x37, 0xbf, 0xc3, 0xff];
    let names: number[][] = [[]];
    const all = Array.from({ length: 5 }, () => {
      names = names.flatMap((name) => bytes.map((byte) => [...name, byte]));
      return names;
    }).flat();
    const paths = parseTree(treeOf(...all.map((name) => ['100644', name] as const)));
    expect(new Set(paths.map(({ path }) => path)).size).toBe(all.length);
  });

  it('keeps a byte order mark, which is part of the name', () => {
    expect(parseTree(treeOf(['100644', '\uFEFFa.txt']))[0].path).toBe('\uFEFFa.txt');
  });

  it('reads an empty tree', () => {
    expect(parseTree(new Uint8Array())).toEqual([]);
  });

  it('fails at a tree that is cut off, wherever that is', () => {
    const tree = treeOf(['100644', 'a.txt'], ['40000', 'docs']);
    const first = treeOf(['100644', 'a.txt']).length;
    for (let end = 1; end < tree.length; end++) {
      const parse = () => parseTree(tree.subarray(0, end)).map(({ path }) => path);
      if (end === first) expect(parse()).toEqual(['a.txt']);
      else expect(parse, `after ${end} bytes`).toThrow('damaged');
    }
  });
});
