import { AuthoredCommit, blendStrength, collaboratorsOf, computeTeamGraph } from './team-graph';

/** ISO timestamp for day N of 2026, for legible temporal fixtures. */
const day = (n: number): string => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

/** A commit by `name`, whose id is the lower-cased name; undated unless told otherwise. */
const by = (name: string, files: string[], authoredAt = ''): AuthoredCommit => ({
  author: { id: name.toLowerCase(), name, bot: name.endsWith('[bot]') },
  authoredAt,
  files,
});

const COMMITS: AuthoredCommit[] = [
  by('Ada', ['auth.ts', 'session.ts']),
  by('Bo', ['auth.ts', 'session.ts']),
  by('Ada', ['auth.ts']),
  by('Cy', ['db.ts']),
  by('Cy', ['db.ts', 'schema.ts']),
];

describe('computeTeamGraph', () => {
  it('counts each developer’s commits and distinct files', () => {
    const graph = computeTeamGraph(COMMITS);
    const byName = new Map(graph.developers.map((d) => [d.name, d]));

    expect(graph.developers.map((d) => d.name)).toEqual(['Ada', 'Cy', 'Bo']); // commits desc
    expect(byName.get('Ada')).toMatchObject({ commits: 2, files: 2, collaborators: 1 });
    expect(byName.get('Bo')).toMatchObject({ commits: 1, files: 2, collaborators: 1 });
    expect(byName.get('Cy')).toMatchObject({ commits: 2, files: 2, collaborators: 0 });
  });

  it('ties developers by shared files, scored by Jaccard overlap', () => {
    const graph = computeTeamGraph(COMMITS);

    // Ada and Bo both touched auth.ts and session.ts (2 shared); their union of
    // files is also {auth, session} → strength 1. Cy shares nothing. With no
    // dates on these commits the temporal strength is 0.
    expect(graph.collaborations).toEqual([
      { a: 'ada', b: 'bo', sharedFiles: 2, strength: 1, temporalStrength: 0 },
    ]);
  });

  it('reports a partial-overlap strength below 1', () => {
    // Ada: {a, b}; Bo: {b, c}. Shared {b} = 1; union {a, b, c} = 3 → 1/3.
    const graph = computeTeamGraph([by('Ada', ['a', 'b']), by('Bo', ['b', 'c'])]);
    expect(graph.collaborations[0]).toMatchObject({ a: 'ada', b: 'bo', sharedFiles: 1 });
    expect(graph.collaborations[0].strength).toBeCloseTo(1 / 3, 10);
  });

  it('groups developers into connected components and flags silos', () => {
    const graph = computeTeamGraph(COMMITS);

    // Ada–Bo are joined by shared files; Cy stands alone.
    expect(graph.components).toEqual([['ada', 'bo'], ['cy']]);
    expect(graph.silos).toEqual(['cy']);
  });

  it('merges a bridge developer’s two groups into one component', () => {
    // Bridge touches a file from each side, linking the otherwise separate pairs.
    const graph = computeTeamGraph([
      by('Ada', ['x']),
      by('Bo', ['x']),
      by('Cy', ['y']),
      by('Di', ['y']),
      by('Bridge', ['x', 'y']),
    ]);
    expect(graph.components).toHaveLength(1);
    expect(graph.components[0]).toEqual(['ada', 'bo', 'bridge', 'cy', 'di']);
    expect(graph.silos).toEqual([]);
  });

  it('counts the author of a commit without files, a sweep say, but ties them to no one', () => {
    const graph = computeTeamGraph([by('Ada', []), by('Bo', ['a', 'b']), by('Cy', ['a', 'b'])]);

    expect(graph.developers.find((d) => d.id === 'ada')).toMatchObject({
      commits: 1,
      files: 0,
      collaborators: 0,
    });
    expect(graph.collaborations).toEqual([
      { a: 'bo', b: 'cy', sharedFiles: 2, strength: 1, temporalStrength: 0 },
    ]);
    expect(graph.silos).toEqual(['ada']);
  });

  it('leaves bots out, which would otherwise tie everyone whose files they bump', () => {
    const graph = computeTeamGraph([
      by('Ada', ['a/package.json']),
      by('Bo', ['b/package.json']),
      by('renovate[bot]', ['a/package.json', 'b/package.json']),
    ]);
    expect(graph.developers.map((d) => d.name)).toEqual(['Ada', 'Bo']);
    expect(graph.collaborations).toEqual([]);
  });

  it('honours a higher minimum shared-files threshold', () => {
    const graph = computeTeamGraph(COMMITS, { minShared: 3 });
    // Ada↔Bo share only 2 files (< 3), so no tie survives.
    expect(graph.collaborations).toEqual([]);
    expect(graph.silos).toEqual(['ada', 'cy', 'bo']);
  });

  it('returns the empty graph for no commits', () => {
    const graph = computeTeamGraph([]);
    expect(graph.developers).toEqual([]);
    expect(graph.collaborations).toEqual([]);
    expect(graph.components).toEqual([]);
    expect(graph.silos).toEqual([]);
  });

  it('tells developers apart by identity, not by name', () => {
    const sam = (id: string, files: string[]): AuthoredCommit => ({
      author: { id, name: 'Sam', bot: false },
      authoredAt: '',
      files,
    });
    const graph = computeTeamGraph([
      sam('sam1@x.io', ['a.ts']),
      sam('sam1@x.io', ['b.ts']),
      sam('sam2@x.io', ['b.ts']),
    ]);
    expect(graph.developers).toEqual([
      { id: 'sam1@x.io', name: 'Sam', commits: 2, files: 2, collaborators: 1 },
      { id: 'sam2@x.io', name: 'Sam', commits: 1, files: 1, collaborators: 1 },
    ]);
  });

  it('weights a recent tight handoff above a recent loose one (proximity)', () => {
    const graph = computeTeamGraph(
      [
        // Ada & Bo edit f1 at the same moment, at the tip.
        by('Ada', ['f1.ts'], day(400)),
        by('Bo', ['f1.ts'], day(400)),
        // Ada & Cy edit f2 a month apart, but the later edit is also at the tip.
        by('Ada', ['f2.ts'], day(370)),
        by('Cy', ['f2.ts'], day(400)),
      ],
      { proximityHalfLifeDays: 30 },
    );
    const adaBo = graph.collaborations.find((e) => e.a === 'ada' && e.b === 'bo')!;
    const adaCy = graph.collaborations.find((e) => e.a === 'ada' && e.b === 'cy')!;
    // Both land at the tip (age 0), so only the gap separates them.
    expect(adaBo.temporalStrength).toBeGreaterThan(adaCy.temporalStrength);
    expect(adaBo.temporalStrength).toBeLessThanOrEqual(adaBo.strength);
  });

  it('fades a tie as its handoff ages, even when the edits were simultaneous', () => {
    const graph = computeTeamGraph([
      // An old, same-moment handoff…
      by('Ada', ['old.ts'], day(0)),
      by('Bo', ['old.ts'], day(0)),
      // …and a current one at the tip (defines "now" for the age decay).
      by('Cy', ['new.ts'], day(400)),
      by('Di', ['new.ts'], day(400)),
    ]);
    const adaBo = graph.collaborations.find((e) => e.a === 'ada' && e.b === 'bo')!;
    const cyDi = graph.collaborations.find((e) => e.a === 'cy' && e.b === 'di')!;
    // Identical all-time strength and gap (0), but the ~400-day-old tie fades.
    expect(adaBo.strength).toBeCloseTo(cyDi.strength, 10);
    expect(cyDi.temporalStrength).toBeGreaterThan(0.9);
    expect(adaBo.temporalStrength).toBeLessThan(0.1);
  });

  it('measures age from the newest commit even when it ties nobody', () => {
    for (const newest of [by('Sweep', [], day(400)), by('renovate[bot]', ['x.ts'], day(400))]) {
      const graph = computeTeamGraph(
        [by('Ada', ['a.ts'], day(0)), by('Bo', ['a.ts'], day(1)), newest],
        { recencyHalfLifeDays: 90 },
      );
      // The handoff itself was tight, but by day 400 it is stale.
      expect(graph.collaborations).toHaveLength(1);
      expect(graph.collaborations[0].temporalStrength).toBeLessThan(0.1);
    }
  });

  it('finds the best handoff among many edits without a quadratic blow-up', () => {
    const graph = computeTeamGraph(
      [
        by('A', ['f.ts'], day(0)),
        by('A', ['f.ts'], day(100)),
        by('A', ['f.ts'], day(200)),
        by('B', ['f.ts'], day(5)),
        by('B', ['f.ts'], day(201)),
      ],
      { proximityHalfLifeDays: 30, recencyHalfLifeDays: 90 },
    );
    const ab = graph.collaborations.find((e) => e.a === 'a' && e.b === 'b')!;
    // Best pair is A@200 ↔ B@201: gap 1 day, age 0 (latest = 201). union = 1.
    expect(ab.temporalStrength).toBeCloseTo(2 ** (-1 / 30), 4);
  });
});

describe('blendStrength', () => {
  it('interpolates from all-time at weight 0 to temporal at weight 1', () => {
    expect(blendStrength(0.8, 0.2, 0)).toBeCloseTo(0.8);
    expect(blendStrength(0.8, 0.2, 1)).toBeCloseTo(0.2);
    expect(blendStrength(0.8, 0.2, 0.5)).toBeCloseTo(0.5);
  });
});

describe('collaboratorsOf', () => {
  it('lists a developer’s collaborators, most shared files first', () => {
    const graph = computeTeamGraph([
      by('Ada', ['a', 'b', 'c']),
      by('Bo', ['a', 'b']), // shares 2 with Ada
      by('Cy', ['c']), // shares 1 with Ada
    ]);
    expect(collaboratorsOf(graph, 'ada')).toEqual([
      { id: 'bo', name: 'Bo', sharedFiles: 2, strength: 2 / 3, temporalStrength: 0 },
      { id: 'cy', name: 'Cy', sharedFiles: 1, strength: 1 / 3, temporalStrength: 0 },
    ]);
  });

  it('honours the limit and returns nothing for an isolated or unknown developer', () => {
    const graph = computeTeamGraph(COMMITS);
    expect(collaboratorsOf(graph, 'ada', 0)).toEqual([]);
    expect(collaboratorsOf(graph, 'cy')).toEqual([]); // a silo
    expect(collaboratorsOf(graph, 'nobody')).toEqual([]);
  });

  it('reorders equal-shared collaborators by the temporal weight', () => {
    // Hub shares one file with each of Amy (stale) and Zoe (recent handoff).
    const graph = computeTeamGraph([
      by('Hub', ['a.ts'], day(0)),
      by('Hub', ['b.ts'], day(0)),
      by('Amy', ['a.ts'], day(400)),
      by('Zoe', ['b.ts'], day(1)),
    ]);
    // All-time, the tie is a draw (1 shared file each) so name order wins → Amy.
    expect(collaboratorsOf(graph, 'hub', Infinity, 0).map((c) => c.name)).toEqual(['Amy', 'Zoe']);
    // Weighted toward recency, Zoe's day-apart handoff outranks Amy's stale tie.
    expect(collaboratorsOf(graph, 'hub', Infinity, 1).map((c) => c.name)).toEqual(['Zoe', 'Amy']);
  });
});
