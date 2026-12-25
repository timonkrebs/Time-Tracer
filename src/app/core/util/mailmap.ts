/**
 * `.mailmap` — git's own alias file for authors (gitmailmap(5)), which
 * `git log`, `git shortlog` and `git blame` apply too. Each line maps the name
 * and/or e-mail a commit carries to the ones the person goes by:
 *
 * ```
 * Proper Name <commit@email>
 * <proper@email> <commit@email>
 * Proper Name <proper@email> <commit@email>
 * Proper Name <proper@email> Commit Name <commit@email>
 * ```
 *
 * It is the one source that can state what no heuristic can know: that two
 * unrelated-looking spellings are one person, or that two people who share a
 * name are not.
 */

/** What an entry replaces; a missing field keeps what the commit says. */
export interface Replacement {
  name?: string;
  email?: string;
}

/** All entries for one commit e-mail. */
interface Entry extends Replacement {
  /** Entries that apply only when the commit's name matches as well. */
  readonly byName: Map<string, Replacement>;
}

/** `Name <email>`, optionally followed by a second `Name <email>`. */
const LINE = /^\s*([^<]*?)\s*<([^>]+)>(?:\s*([^<]*?)\s*<([^>]*)>)?/;

export class Mailmap {
  private readonly entries = new Map<string, Entry>();

  /** Parses the text of a `.mailmap` file; lines git would ignore are ignored. */
  static parse(text: string): Mailmap {
    const mailmap = new Mailmap();
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('#')) continue;
      const match = LINE.exec(line);
      if (!match) continue;
      const [, name, email, commitName, commitEmail] = match;
      // With a single address, that address is the commit's and only the name is replaced.
      if (commitEmail === undefined) mailmap.add({ name }, email, '');
      else mailmap.add({ name, email }, commitEmail, commitName);
    }
    return mailmap;
  }

  /**
   * What the file says to use instead of a commit's name and e-mail, or null
   * when no entry applies. Names and addresses match regardless of case, as in
   * git; a field the entry leaves out keeps the commit's own value.
   */
  lookup(name: string, email: string): Replacement | null {
    const entry = this.entries.get(email.trim().toLowerCase());
    if (!entry) return null;
    return entry.byName.get(name.trim().toLowerCase()) ?? entry;
  }

  private add(proper: Replacement, commitEmail: string, commitName: string): void {
    const key = commitEmail.trim().toLowerCase();
    let entry = this.entries.get(key);
    if (!entry) this.entries.set(key, (entry = { byName: new Map() }));
    if (commitName) {
      entry.byName.set(commitName.toLowerCase(), {
        name: proper.name || undefined,
        email: proper.email || undefined,
      });
    } else {
      // A later line completes or overrides an earlier one for the same address.
      if (proper.name) entry.name = proper.name;
      if (proper.email) entry.email = proper.email;
    }
  }
}

/** A repository without a `.mailmap`. */
export const EMPTY_MAILMAP = new Mailmap();
