import { CommitAuthor, isBotAuthor, resolveAuthors } from './identity';
import { Mailmap } from './mailmap';

const by = (authorName: string, authorEmail: string | null = null): CommitAuthor => ({
  authorName,
  authorEmail,
});

/** `count` commits by the same author. */
const times = (count: number, author: CommitAuthor): CommitAuthor[] =>
  Array.from({ length: count }, () => author);

/** Distinct people behind `commits`, by display name. */
function people(commits: readonly CommitAuthor[], mailmap?: Mailmap): string[] {
  const index = resolveAuthors(commits, mailmap);
  return [...new Map(commits.map((c) => [index.of(c).id, index.of(c).name])).values()];
}

describe('resolveAuthors', () => {
  it('counts spellings that differ only in case or spacing as one person', () => {
    expect(
      people([by('Timon', 'a@x.io'), by('timon', 'b@x.io'), by('  TIMON ', null), by('Timon')]),
    ).toEqual(['Timon']);
    expect(people([by('Ada  Lovelace'), by('ada lovelace')])).toHaveLength(1);
  });

  it('joins names that share an address, regardless of its case', () => {
    expect(people([by('Tim', 'tim@x.io'), by('Timon Krebs', 'Tim@X.io')])).toHaveLength(1);
  });

  it('links transitively over names and addresses', () => {
    const chain = [
      by('Timon', 'home@x.io'),
      by('tsharp', 'home@x.io'),
      by('tsharp', 'work@x.io'),
      by('T. Krebs', 'work@x.io'),
    ];
    expect(people(chain)).toHaveLength(1);
  });

  it('keeps unrelated people apart', () => {
    expect(people([by('Ada', 'ada@x.io'), by('Bo', 'bo@x.io'), by('Cy')])).toEqual([
      'Ada',
      'Bo',
      'Cy',
    ]);
  });

  it('treats both no-reply forms of an account as the same address', () => {
    expect(
      people([
        by('Ada', '123+ada@users.noreply.github.com'),
        by('Countess', 'ada@users.noreply.github.com'),
      ]),
    ).toHaveLength(1);
    expect(
      people([
        by('Bo', '77-bo@users.noreply.gitlab.com'),
        by('Bohr', 'bo@users.noreply.gitlab.com'),
      ]),
    ).toHaveLength(1);
  });

  it('does not link people over an address that several of them can share', () => {
    for (const shared of [
      'noreply@github.com',
      'no-reply@corp.example',
      'root@localhost',
      'dev@localhost.localdomain',
      'you@example.com',
      'not an address',
      '',
    ]) {
      expect(people([by('Ada', shared), by('Bo', shared)]), shared).toEqual(['Ada', 'Bo']);
    }
  });

  it('does not link people over a placeholder name, and keeps them distinguishable', () => {
    const names = people([by('root', 'ops@a.io'), by('root', 'ops@b.io'), by('Unknown')]);
    expect(names).toEqual(['root (ops@a.io)', 'root (ops@b.io)', 'Unknown']);
  });

  it('gives a placeholder name the person’s real name when the address knows it', () => {
    expect(people([by('root', 'ada@x.io'), by('root', 'ada@x.io'), by('Ada', 'ada@x.io')])).toEqual(
      ['Ada'],
    );
  });

  it('does not fuse two people over one commit made on the other’s machine', () => {
    const commits = [
      ...times(40, by('Ada', 'ada@x.io')),
      ...times(40, by('Bo', 'bo@x.io')),
      by('Ada', 'bo@x.io'), // Ada at Bo's desk
    ];
    const index = resolveAuthors(commits);
    expect(people(commits)).toEqual(['Ada', 'Bo']);
    // The name says who made it.
    expect(index.of(by('Ada', 'bo@x.io')).name).toBe('Ada');
  });

  it('shows the spelling used most, preferring capitals on a tie', () => {
    expect(people([by('timon'), by('timon'), by('Timon')])).toEqual(['timon']);
    expect(people([by('timon'), by('Timon')])).toEqual(['Timon']);
  });

  it('keeps a person’s id while older commits join the history', () => {
    const recent = [by('Timon', 'home@x.io')];
    const older = [...recent, by('timon', 'old@x.io'), by('tsharp', 'old@x.io')];
    expect(resolveAuthors(older).of(recent[0]).id).toBe(resolveAuthors(recent).of(recent[0]).id);
  });

  it('applies .mailmap: it joins aliases and separates people of the same name', () => {
    const mailmap = Mailmap.parse(
      [
        'Timon Krebs <timon@x.io> <tsharp@old.io>',
        'Sam (Backend) <sam1@x.io>',
        'Sam (Frontend) <sam2@x.io>',
      ].join('\n'),
    );
    const commits = [
      by('timon', 'timon@x.io'),
      by('timon', 'timon@x.io'),
      by('tsharp', 'tsharp@old.io'),
      by('Sam', 'sam1@x.io'),
      by('Sam', 'sam2@x.io'),
    ];

    expect(people(commits)).toEqual(['timon', 'tsharp', 'Sam']);
    expect(people(commits, mailmap)).toEqual(['Timon Krebs', 'Sam (Backend)', 'Sam (Frontend)']);
  });

  it('marks automated accounts and never merges a person into one', () => {
    const commits = [
      by('Ada', 'ada@x.io'),
      by('semantic-release', 'ada@x.io'), // a release script under Ada's account
      by('renovate[bot]', '29139614+renovate[bot]@users.noreply.github.com'),
    ];
    const index = resolveAuthors(commits);
    expect(commits.map((c) => index.of(c).bot)).toEqual([false, true, true]);
    expect(people(commits)).toHaveLength(3);
  });

  it('resolves an author it has not seen as a person of their own', () => {
    const index = resolveAuthors([by('Ada', 'ada@x.io')]);
    expect(index.of(by('Zoe', 'zoe@x.io'))).toEqual({ id: 'zoe@x.io', name: 'Zoe', bot: false });
  });
});

describe('AuthorIndex.equals', () => {
  it('tells whether more commits changed who is who', () => {
    const before = resolveAuthors([by('Ada', 'ada@x.io'), by('Bo', 'bo@x.io')]);
    const same = resolveAuthors([...times(3, by('Ada', 'ada@x.io')), by('Bo', 'bo@x.io')]);
    const renamed = resolveAuthors([by('Ada', 'ada@x.io'), by('Bo', 'ada@x.io')]);

    expect(before.equals(same)).toBe(true);
    expect(before.equals(renamed)).toBe(false);
  });
});

describe('isBotAuthor', () => {
  it('matches automated accounts but not lookalike human names', () => {
    for (const bot of ['dependabot[bot]', 'github-actions[bot]', 'GitHub Actions', 'renovate']) {
      expect(isBotAuthor(by(bot)), bot).toBe(true);
    }
    for (const human of ['Abbot', 'robot', 'Ada Lovelace']) {
      expect(isBotAuthor(by(human)), human).toBe(false);
    }
  });

  it('recognizes an automated account by its address', () => {
    expect(isBotAuthor(by('Copilot', '198982749+copilot[bot]@users.noreply.github.com'))).toBe(
      true,
    );
  });
});
