/**
 * Author identity — which person a commit counts for.
 *
 * Git stores an author as free text, so one person easily appears as "Timon",
 * "timon" and under two e-mail addresses. Everything that counts people (team
 * graph, knowledge, bus factor, owners, code age, authors per file) has to
 * agree on who is who, so all of it aggregates on the identity resolved here
 * and never on the raw strings.
 *
 * Two commits belong to the same person when, after applying the repository's
 * `.mailmap` (see {@link Mailmap}), they share
 *
 * - an **e-mail address**, regardless of case, or
 * - a **name**, regardless of case and spacing — like `git shortlog`.
 *
 * Both links are transitive. Values that say nothing about a person do not
 * link: placeholder names ("root", "unknown"), shared or unset addresses
 * (`noreply@…`, `…@localhost`), and a name/address pairing so rare that it is
 * most likely a commit made on somebody else's machine. Two different people
 * who share a name need a `.mailmap` entry to be told apart, as in git.
 *
 * Pure and deterministic: the same commits always resolve to the same people.
 */

import { EMPTY_MAILMAP, Mailmap } from './mailmap';
import { UnionFind } from './union-find';

/** The author of a commit, as the provider reports it. */
export interface CommitAuthor {
  readonly authorName: string;
  readonly authorEmail?: string | null;
}

/** One contributor, whatever spellings their commits carry. */
export interface AuthorIdentity {
  /** Stable key: the address of their first known commit, else their name. */
  readonly id: string;
  /** Display name: the one `.mailmap` declares, else the one used most. */
  readonly name: string;
  /** True for automated accounts (dependency bots, CI), which are not people. */
  readonly bot: boolean;
}

/** Names that stand for "nobody in particular", so they never link commits. */
const PLACEHOLDER_NAMES = new Set([
  '',
  '(no author)',
  'admin',
  'administrator',
  'anonymous',
  'author',
  'developer',
  'no author',
  'nobody',
  'root',
  'test',
  'ubuntu',
  'unknown',
  'user',
  'username',
  'your name',
]);

/** Mailboxes and hosts that several people can share, so they never link commits. */
const SHARED_MAILBOX = /^(no-?reply|nobody|none|root|unknown)$/;
const UNSET_HOST =
  /^(localhost(\.localdomain)?|example\.(com|net|org)|none|\(none\)|unknown|invalid)$/;

/**
 * A pairing of name and address that makes up less than this share of both the
 * name's and the address's commits is taken for a slip — one commit made on a
 * colleague's machine — and does not fuse the two people.
 */
const SLIP_SHARE = 0.05;

/**
 * Automated authors (CI, dependency bots). Anchored to keep false positives out
 * ("Abbot" and "robot" do not match).
 */
const BOT_NAME =
  /\[bot\]$|^(dependabot(-preview)?|renovate|greenkeeper|github[ -]actions?|semantic-release|snyk|mergify|imgbot|allcontributors)([ -]bot)?$/i;

/** Whether an author is an automated account, by name or by its `[bot]` address. */
export function isBotAuthor(author: CommitAuthor): boolean {
  return (
    BOT_NAME.test(author.authorName.trim()) || /\[bot\]@/i.test(author.authorEmail?.trim() ?? '')
  );
}

/** Resolves commit authors to identities; build one with {@link resolveAuthors}. */
export class AuthorIndex {
  constructor(private readonly bySpelling: ReadonlyMap<string, AuthorIdentity>) {}

  /** The person `author` counts for. */
  of(author: CommitAuthor): AuthorIdentity {
    // A spelling the index has not seen stands for itself.
    return this.bySpelling.get(spellingOf(author)) ?? resolveAuthors([author]).of(author);
  }

  /** Whether both indexes know the same spellings and resolve them alike. */
  equals(other: AuthorIndex): boolean {
    if (this === other) return true;
    if (this.bySpelling.size !== other.bySpelling.size) return false;
    for (const [spelling, mine] of this.bySpelling) {
      const theirs = other.bySpelling.get(spelling);
      if (!theirs || theirs.id !== mine.id || theirs.name !== mine.name || theirs.bot !== mine.bot)
        return false;
    }
    return true;
  }
}

/** One distinct name/e-mail combination and how it links to others. */
interface Spelling {
  readonly name: string;
  readonly email: string;
  /** Whether `.mailmap` declared the name, which then beats any vote. */
  readonly declared: boolean;
  readonly bot: boolean;
  /** Link keys; null when the value says nothing about a person. */
  readonly nameKey: string | null;
  readonly emailKey: string | null;
  /** Key used when neither links: the exact combination. */
  readonly ownKey: string;
  commits: number;
}

/**
 * Groups the authors of `commits` into people. Order matters only for the ids:
 * a person's id comes from their first commit in the sequence, so it stays put
 * while a walk keeps appending older commits.
 */
export function resolveAuthors(
  commits: Iterable<CommitAuthor>,
  mailmap: Mailmap = EMPTY_MAILMAP,
): AuthorIndex {
  const spellings = new Map<string, Spelling>();
  for (const commit of commits) {
    const text = spellingOf(commit);
    const known = spellings.get(text);
    if (known) known.commits++;
    else spellings.set(text, readSpelling(commit, mailmap));
  }

  const commitsPer = new Map<string, number>();
  for (const { nameKey, emailKey, commits: count } of spellings.values()) {
    for (const key of [nameKey, emailKey]) {
      if (key) commitsPer.set(key, (commitsPer.get(key) ?? 0) + count);
    }
  }

  // Link every name to the addresses it occurs with; each resulting set of keys
  // is one person, represented by the key of their first commit.
  const people = new UnionFind();
  const keyBySpelling = new Map<string, string>();
  for (const [text, { nameKey, emailKey, ownKey, commits: count }] of spellings) {
    let key = emailKey ?? nameKey ?? ownKey;
    if (nameKey && emailKey) {
      const usual = Math.min(commitsPer.get(nameKey)!, commitsPer.get(emailKey)!);
      if (count < usual * SLIP_SHARE) key = nameKey;
      else people.union(emailKey, nameKey);
    }
    people.add(key);
    keyBySpelling.set(text, key);
  }

  const groups = new Map<string, Spelling[]>();
  for (const [text, spelling] of spellings) {
    const person = people.find(keyBySpelling.get(text)!);
    const group = groups.get(person);
    if (group) group.push(spelling);
    else groups.set(person, [spelling]);
  }

  // A name normally identifies one person, so only placeholders repeat ("root"
  // on two servers). Those get their address appended, or a list would show
  // entries nobody can tell apart.
  const names = new Map([...groups].map(([person, group]) => [person, pickName(group)]));
  const uses = new Map<string, number>();
  for (const name of names.values()) uses.set(fold(name), (uses.get(fold(name)) ?? 0) + 1);

  const identities = new Map<string, AuthorIdentity>();
  for (const [person, group] of groups) {
    const name = names.get(person)!;
    const address = uses.get(fold(name))! > 1 && group.find((s) => s.email)?.email;
    const { bot } = group[0];
    identities.set(person, {
      // Link keys are "<kind>:<value>"; the kind only matters to keep a bot
      // apart from a person of the same name.
      id: bot ? person : person.slice(2),
      name: address ? `${name} (${address})` : name,
      bot,
    });
  }

  return new AuthorIndex(
    new Map([...keyBySpelling].map(([text, key]) => [text, identities.get(people.find(key))!])),
  );
}

/** The exact text of an author, for looking up a spelling. */
function spellingOf({ authorName, authorEmail }: CommitAuthor): string {
  return `${authorName}\n${authorEmail ?? ''}`; // neither field can contain a newline
}

/** Applies `.mailmap` to an author and works out what it links by. */
function readSpelling(author: CommitAuthor, mailmap: Mailmap): Spelling {
  const proper = mailmap.lookup(author.authorName, author.authorEmail ?? '');
  const name = (proper?.name ?? author.authorName).trim().replace(/\s+/g, ' ');
  const email = foldEmail(proper?.email ?? author.authorEmail ?? '');
  const folded = fold(name);
  const common = { email, declared: proper?.name !== undefined, commits: 1 };

  // Bots link by name alone: their address may be a person's (a release script
  // running under its owner's account), and must not make that person a bot.
  if (isBotAuthor({ authorName: name, authorEmail: email })) {
    const key = `b:${folded}`;
    return { ...common, name, bot: true, nameKey: key, emailKey: null, ownKey: key };
  }

  // A name that is itself an address (some clients set it so) links like one.
  const nameAsEmail = foldEmail(name);
  const nameKey = isPersonal(nameAsEmail) ? `e:${nameAsEmail}` : `n:${folded}`;
  return {
    ...common,
    name: name || email.slice(0, Math.max(0, email.lastIndexOf('@'))) || 'Unknown',
    bot: false,
    nameKey: PLACEHOLDER_NAMES.has(folded) ? null : nameKey,
    emailKey: isPersonal(email) ? `e:${email}` : null,
    ownKey: `o:${folded || 'unknown'}${email ? ` <${email}>` : ''}`,
  };
}

/** A group's display name: the one `.mailmap` declares, else the most used real name. */
function pickName(group: readonly Spelling[]): string {
  const votes = new Map<string, { rank: number; commits: number }>();
  for (const { name, declared, nameKey, commits } of group) {
    const vote = votes.get(name) ?? { rank: 0, commits: 0 };
    vote.rank = Math.max(vote.rank, declared ? 2 : nameKey ? 1 : 0);
    vote.commits += commits;
    votes.set(name, vote);
  }
  // A tie goes to the capitalized spelling, which sorts first by code unit.
  const [[winner]] = [...votes].sort(
    ([a, x], [b, y]) => y.rank - x.rank || y.commits - x.commits || (a < b ? -1 : 1),
  );
  return winner;
}

/** A name for comparison: Unicode-normalized, without case or extra spacing. */
function fold(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * An address for comparison. The no-reply addresses GitHub and GitLab hand out
 * come with and without the numeric account id (`123+login@users.noreply…`);
 * both forms belong to the same account.
 */
function foldEmail(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/^\d+\+(?=[^@]+@users\.noreply\.)/, '')
    .replace(/^\d+-(?=[^@]+@users\.noreply\.gitlab\.)/, '');
}

/** Whether an address belongs to one person, as far as its text can tell. */
function isPersonal(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1 || /\s/.test(email)) return false;
  return !SHARED_MAILBOX.test(email.slice(0, at)) && !UNSET_HOST.test(email.slice(at + 1));
}
