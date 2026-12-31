/** One entry of a git tree: a file, a folder or a submodule. */
export interface TreeChild {
  readonly path: string;
  readonly oid: string;
  readonly type: 'blob' | 'tree' | 'commit';
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The entries of a tree object, sorted by name. In there, each is a mode, a blank, the name, a
 * zero byte and the 20 bytes of the id.
 *
 * isomorphic-git has a reader for this as well. But it refuses the whole tree for a name that is
 * not safe to write to every disk (`...`, `a\b`) and for a mode that only early versions of git
 * wrote. Nothing is written here, and one such file in an old commit would be enough to lose the
 * history of all the others.
 */
export function parseTree(bytes: Uint8Array): TreeChild[] {
  const entries: TreeChild[] = [];
  for (let start = 0; start < bytes.length;) {
    const name = bytes.indexOf(0x20, start) + 1;
    const id = bytes.indexOf(0, name) + 1;
    const end = id + 20;
    if (name === 0 || id === 0 || end > bytes.length) {
      throw new Error('a tree object in it is damaged ("git fsck" tells which one).');
    }
    const kind = parseInt(textOf(bytes.subarray(start, name - 1)), 8) >> 12;
    entries.push({
      path: textOf(bytes.subarray(name, id - 1)),
      oid: Array.from(bytes.subarray(id, end), (byte) => HEX[byte]).join(''),
      type: kind === 0o4 ? 'tree' : kind === 0o16 ? 'commit' : 'blob',
    });
    start = end;
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * A name can be in any encoding. In one that is not UTF-8, the other bytes and the backslash are
 * written as git prints them: `\377` is the byte FF, `\\` a backslash. So are the backslashes of a
 * name that only looks like that. Otherwise, two files could have the same name here, and one of
 * them would show the text of the other.
 */
function textOf(bytes: Uint8Array): string {
  try {
    const name = UTF8.decode(bytes);
    return /\\[23][0-7]{2}/.test(name) ? name.replaceAll('\\', '\\\\') : name;
  } catch {
    const text = (byte: number) =>
      byte < 0x80 ? String.fromCharCode(byte).replace('\\', '\\\\') : `\\${byte.toString(8)}`;
    return Array.from(bytes, text).join('');
  }
}
