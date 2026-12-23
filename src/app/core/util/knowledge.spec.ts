import { KnowledgeCommit, RISK_THRESHOLDS, computeKnowledgeRisk, riskLevel } from './knowledge';

const DAY_MS = 86_400_000;
/** A fixed "now" so age- and inactivity-based weighting is deterministic. */
const NOW = Date.parse('2026-06-14T00:00:00Z');
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * DAY_MS).toISOString();

/** A commit by `name`, whose id is the lower-cased name. */
function kc(authoredAt: string, files: string[], name = 'Ada', deletions = 0): KnowledgeCommit {
  const author = { id: name.toLowerCase(), name, bot: name.endsWith('[bot]') };
  return { author, authoredAt, files, deletions };
}

const opts = { now: NOW };

describe('computeKnowledgeRisk', () => {
  it('tallies total lines deleted per author for the code-eliminator stat', () => {
    const model = computeKnowledgeRisk(
      [
        kc(iso(2), ['a.ts'], 'Ada', 30),
        kc(iso(5), ['b.ts'], 'Ada', 12),
        // A sweep counts for no file, but the lines it removed are gone all the same.
        kc(iso(9), [], 'Ada', 500),
        kc(iso(3), ['c.ts'], 'Linus', 5),
        // A commit whose provider didn't report deletions contributes nothing.
        kc(iso(4), ['d.ts'], 'Linus'),
        // Bots are excluded from the tally entirely.
        kc(iso(1), ['e.ts'], 'dependabot[bot]', 999),
      ],
      new Map([
        ['a.ts', 100],
        ['b.ts', 100],
        ['c.ts', 100],
        ['d.ts', 100],
      ]),
      opts,
    );

    const byName = new Map(model.authors.map((a) => [a.name, a]));
    expect(byName.get('Ada')!.deletions).toBe(542);
    expect(byName.get('Linus')!.deletions).toBe(5);
    expect(byName.has('dependabot[bot]')).toBe(false);
  });

  it('flags a file whose sole author has gone quiet, and spares a co-owned active one', () => {
    const model = computeKnowledgeRisk(
      [
        // 'Gone' last committed ~6 months ago and never since → departed.
        kc(iso(190), ['src/legacy.ts'], 'Gone'),
        kc(iso(210), ['src/legacy.ts'], 'Gone'),
        // Two contributors still active this week share the other file.
        kc(iso(3), ['src/live.ts'], 'Ada'),
        kc(iso(5), ['src/live.ts'], 'Linus'),
      ],
      new Map([
        ['src/legacy.ts', 800],
        ['src/live.ts', 400],
      ]),
      opts,
    );

    const legacy = model.files.find((f) => f.path === 'src/legacy.ts')!;
    const live = model.files.find((f) => f.path === 'src/live.ts')!;

    // The orphaned file ranks first and carries most of its risk.
    expect(model.files[0].path).toBe('src/legacy.ts');
    expect(legacy.orphanedShare).toBeGreaterThan(0.5);
    expect(legacy.primaryExpert!.name).toBe('Gone');
    expect(legacy.primaryExpert!.active).toBe(false);

    // The actively co-owned file is barely at risk.
    expect(live.orphanedShare).toBeLessThan(0.05);
    expect(live.experts.every((e) => e.active)).toBe(true);
    expect(legacy.riskScore).toBeGreaterThan(live.riskScore);
  });

  it('ranks orphaned files by size, not by how recently they were last touched', () => {
    const model = computeKnowledgeRisk(
      [
        // A big file abandoned very long ago by a departed author (tiny recency
        // weight) — the textbook knowledge-loss case.
        kc(iso(900), ['src/big-legacy.ts'], 'Alex'),
        // A smaller file abandoned more recently (still long ago) by another.
        kc(iso(200), ['src/small-old.ts'], 'Blake'),
      ],
      new Map([
        ['src/big-legacy.ts', 3000],
        ['src/small-old.ts', 300],
      ]),
      opts,
    );

    const big = model.files.find((f) => f.path === 'src/big-legacy.ts')!;
    const small = model.files.find((f) => f.path === 'src/small-old.ts')!;

    // Both are orphaned (their authors are long gone)…
    expect(big.orphanedShare).toBeGreaterThan(0.5);
    expect(small.orphanedShare).toBeGreaterThan(0.5);
    // …and the larger file is the bigger knowledge loss, even though it was last
    // touched far less recently — recency must not drive the ranking.
    expect(big.riskScore).toBeGreaterThan(small.riskScore);
    expect(model.files[0].path).toBe('src/big-legacy.ts');
  });

  it('still ranks by orphaned share when the provider reports no file sizes', () => {
    const model = computeKnowledgeRisk(
      [kc(iso(220), ['src/legacy.ts'], 'Gone'), kc(iso(2), ['src/live.ts'], 'Ada')],
      new Map(), // GitLab / Bitbucket Server give tree entries without sizes
      opts,
    );
    const legacy = model.files.find((f) => f.path === 'src/legacy.ts')!;
    // Falls back to a flat weight, so an orphaned file still scores (not all-zero).
    expect(legacy.riskScore).toBeGreaterThan(0);
    expect(model.files[0].path).toBe('src/legacy.ts');
  });

  it('weights a more recent author as the primary expert of a shared file', () => {
    const model = computeKnowledgeRisk(
      [
        kc(iso(2), ['src/shared.ts'], 'Recent'),
        kc(iso(300), ['src/shared.ts'], 'Older'),
        kc(iso(330), ['src/shared.ts'], 'Older'),
      ],
      new Map(),
      opts,
    );
    const shared = model.files[0];
    // Two old commits, but the single fresh one carries more weighted knowledge.
    expect(shared.primaryExpert!.name).toBe('Recent');
    expect(shared.experts.find((e) => e.name === 'Recent')!.share).toBeGreaterThan(0.5);
  });

  it('does not take a bot for someone who knows the code', () => {
    const model = computeKnowledgeRisk(
      [kc(iso(5), ['src/a.ts'], 'Ada'), kc(iso(1), ['src/a.ts'], 'dependabot[bot]')],
      new Map(),
      opts,
    );
    expect(model.authors.map((a) => a.name)).toEqual(['Ada']);
    expect(model.files[0].experts.map((e) => [e.name, e.share])).toEqual([['Ada', 1]]);
  });

  it('tells contributors apart by identity, not by name', () => {
    const sam = (id: string): KnowledgeCommit => ({
      ...kc(iso(1), ['src/a.ts']),
      author: { id, name: 'Sam', bot: false },
    });
    const model = computeKnowledgeRisk(
      [sam('sam1@x.io'), sam('sam1@x.io'), sam('sam2@x.io')],
      new Map(),
      opts,
    );
    expect(model.authors.map((a) => [a.id, a.name, a.commits])).toEqual([
      ['sam1@x.io', 'Sam', 2],
      ['sam2@x.io', 'Sam', 1],
    ]);
    expect(model.files[0].experts.map((e) => e.id)).toEqual(['sam1@x.io', 'sam2@x.io']);
  });

  it('counts a commit without files, a sweep say, as presence of its author', () => {
    const model = computeKnowledgeRisk(
      [
        // Ada wrote auth.ts long ago, and her only recent commit is a sweep.
        kc(iso(220), ['src/auth.ts'], 'Ada'),
        kc(iso(2), [], 'Ada'),
      ],
      new Map(),
      opts,
    );

    const ada = model.authors.find((a) => a.name === 'Ada')!;
    expect(ada).toMatchObject({ commits: 2, active: true, lastActiveAt: iso(2) });
    // The sweep made her an expert on nothing new…
    expect(model.files.map((f) => f.path)).toEqual(['src/auth.ts']);
    expect(ada.knowledge).toBeCloseTo(2 ** (-220 / 90), 10);
    // …but auth.ts is not orphaned, because she is still around.
    expect(model.files[0].orphanedShare).toBeLessThan(0.05);
    expect(model.files[0].primaryExpert!.active).toBe(true);
  });

  it('omits files whose only authorship is undated, instead of showing 0% risk', () => {
    const model = computeKnowledgeRisk(
      [
        kc(iso(3), ['src/dated.ts'], 'Ada'),
        // Bea's commit has no parseable date (the provider left it blank).
        kc('', ['src/undated.ts'], 'Bea'),
      ],
      new Map([
        ['src/dated.ts', 100],
        ['src/undated.ts', 100],
      ]),
      opts,
    );

    // The undated file is left out — there's no temporal basis to call it owned…
    expect(model.files.map((f) => f.path)).toEqual(['src/dated.ts']);
    // …but its author still registers as present (the commit did happen).
    const bea = model.authors.find((a) => a.name === 'Bea')!;
    expect(bea.commits).toBe(1);
    expect(bea.lastActiveAt).toBeNull();
  });

  it('summarizes contributor presence sorted by knowledge with activity flags', () => {
    const model = computeKnowledgeRisk(
      [
        kc(iso(1), ['a.ts'], 'Active'),
        kc(iso(2), ['b.ts'], 'Active'),
        kc(iso(400), ['c.ts'], 'Gone'),
      ],
      new Map(),
      opts,
    );
    expect(model.authors[0].name).toBe('Active');
    const active = model.authors.find((a) => a.name === 'Active')!;
    const gone = model.authors.find((a) => a.name === 'Gone')!;
    expect(active.active).toBe(true);
    expect(active.departed).toBeLessThan(0.1);
    expect(gone.active).toBe(false);
    expect(gone.departed).toBeGreaterThan(0.5);
  });

  it('computes a bus factor from the knowledge concentration', () => {
    const model = computeKnowledgeRisk(
      [
        // One author dominates → bus factor 1.
        kc(iso(1), ['solo.ts'], 'Ada'),
        kc(iso(2), ['solo.ts'], 'Ada'),
        kc(iso(3), ['solo.ts'], 'Ada'),
        kc(iso(4), ['solo.ts'], 'Bob'),
      ],
      new Map(),
      opts,
    );
    expect(model.files[0].busFactor).toBe(1);
  });

  it('clamps future-dated commits (clock skew) rather than over-weighting them', () => {
    const model = computeKnowledgeRisk([kc(iso(-30), ['a.ts'], 'Ada')], new Map(), opts);
    // Weight is clamped to 1, and a just-"committed" author is fully active.
    expect(model.authors[0].knowledge).toBeCloseTo(1, 5);
    expect(model.authors[0].active).toBe(true);
    expect(model.files[0].orphanedShare).toBeLessThan(0.05);
  });

  it('handles an empty history', () => {
    const model = computeKnowledgeRisk([], new Map(), opts);
    expect(model).toEqual({ authors: [], files: [] });
  });
});

describe('riskLevel', () => {
  it('maps orphaned share onto well-known→orphaned buckets', () => {
    expect(riskLevel(0)).toBe(0);
    expect(riskLevel(0.1)).toBe(0);
    expect(riskLevel(0.25)).toBe(1);
    expect(riskLevel(0.5)).toBe(2);
    expect(riskLevel(0.8)).toBe(3);
    expect(riskLevel(1)).toBe(4);
  });

  it('changes band exactly at each RISK_THRESHOLDS boundary', () => {
    RISK_THRESHOLDS.forEach((threshold, level) => {
      expect(riskLevel(threshold)).toBe(level);
      if (level > 0) expect(riskLevel(threshold - 0.001)).toBe(level - 1);
    });
  });
});
