import { DiffOp, computeFileDiff, diffLines, splitLines } from './diff';
import {
  LineRange,
  changeRegions,
  followRange,
  formatLineRange,
  hunkChangeRanges,
  hunkChangeRuns,
  hunkChangedRange,
  movedLinePairs,
  parseLineRange,
  regionTouchesRange,
} from './line-range';

function regionsOf(oldText: string, newText: string) {
  return changeRegions(diffLines(splitLines(oldText), splitLines(newText)));
}

function opsOf(oldText: string, newText: string) {
  return diffLines(splitLines(oldText), splitLines(newText));
}

describe('changeRegions', () => {
  it('returns nothing for identical inputs', () => {
    expect(regionsOf('a\nb\n', 'a\nb\n')).toEqual([]);
  });

  it('describes a replacement with both sides', () => {
    expect(regionsOf('a\nb\nc\n', 'a\nX\nc\n')).toEqual([
      { oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 },
    ]);
  });

  it('describes a pure insertion with an empty old side', () => {
    expect(regionsOf('a\nb\n', 'a\nX\nY\nb\n')).toEqual([
      { oldStart: 2, oldCount: 0, newStart: 2, newCount: 2 },
    ]);
  });

  it('describes a pure removal with an empty new side', () => {
    expect(regionsOf('a\nb\nc\n', 'a\nc\n')).toEqual([
      { oldStart: 2, oldCount: 1, newStart: 2, newCount: 0 },
    ]);
  });

  it('keeps separate change runs as separate regions', () => {
    expect(regionsOf('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n')).toEqual([
      { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 },
      { oldStart: 5, oldCount: 1, newStart: 5, newCount: 1 },
    ]);
  });
});

describe('regionTouchesRange', () => {
  const range: LineRange = { start: 5, end: 8 };

  it('detects overlap with a replaced block', () => {
    expect(regionTouchesRange({ oldStart: 1, oldCount: 2, newStart: 8, newCount: 3 }, range)).toBe(
      true,
    );
    expect(regionTouchesRange({ oldStart: 1, oldCount: 2, newStart: 9, newCount: 3 }, range)).toBe(
      false,
    );
    expect(regionTouchesRange({ oldStart: 1, oldCount: 2, newStart: 1, newCount: 5 }, range)).toBe(
      true,
    );
    expect(regionTouchesRange({ oldStart: 1, oldCount: 2, newStart: 1, newCount: 4 }, range)).toBe(
      false,
    );
  });

  it('treats a removal gap inside the range as touching', () => {
    // Gap between new lines 5 and 6.
    expect(regionTouchesRange({ oldStart: 6, oldCount: 2, newStart: 6, newCount: 0 }, range)).toBe(
      true,
    );
    // Gap between 8 and 9 — below the last range line.
    expect(regionTouchesRange({ oldStart: 9, oldCount: 1, newStart: 9, newCount: 0 }, range)).toBe(
      false,
    );
    // Gap between 4 and 5 — above the first range line.
    expect(regionTouchesRange({ oldStart: 5, oldCount: 1, newStart: 5, newCount: 0 }, range)).toBe(
      false,
    );
  });
});

describe('followRange', () => {
  it('maps one-to-one when nothing changed before the range', () => {
    const ops = opsOf('a\nb\nc\nd\n', 'a\nb\nc\nd\nE\n');
    expect(followRange(ops, { start: 2, end: 3 })).toEqual({ start: 2, end: 3 });
  });

  it('shifts by insertions and removals above the range', () => {
    // Two lines inserted at the top: new 5..6 were old 3..4.
    const inserted = opsOf('a\nb\nc\n', 'X\nY\na\nb\nc\n');
    expect(followRange(inserted, { start: 5, end: 5 })).toEqual({ start: 3, end: 3 });
    // One line removed at the top: new 1..2 were old 2..3.
    const removed = opsOf('a\nb\nc\n', 'b\nc\n');
    expect(followRange(removed, { start: 1, end: 2 })).toEqual({ start: 2, end: 3 });
  });

  it('maps a single line inside a replaced block to its positional predecessor', () => {
    // Old 2..5 replaced by new 2..3.
    const ops = opsOf('a\nb\nc\nd\ne\nf\n', 'a\nX\nY\nf\n');
    // New 3 (Y) is at offset 1 of the new block → old 3, not the whole 2..5:
    // a single traced line keeps following a single line.
    expect(followRange(ops, { start: 3, end: 3 })).toEqual({ start: 3, end: 3 });
    // New 2 (X, offset 0) → old 2.
    expect(followRange(ops, { start: 2, end: 2 })).toEqual({ start: 2, end: 2 });
  });

  it('keeps a single line single when a block collapses to one line', () => {
    // Old 2..5 (four lines) collapse into the single new line 2.
    const ops = opsOf('a\nb\nc\nd\ne\nf\n', 'a\nZ\nf\n');
    expect(followRange(ops, { start: 2, end: 2 })).toEqual({ start: 2, end: 2 });
  });

  it('keeps a multi-line range its size over a replaced block (no ballooning)', () => {
    // Old 2..5 replaced by new 2..3. Each line follows its own position inside
    // the block, so the two traced lines map back to two lines (2..3), not the
    // block's whole old extent (2..5) — see issue #9.
    const ops = opsOf('a\nb\nc\nd\ne\nf\n', 'a\nX\nY\nf\n');
    expect(followRange(ops, { start: 2, end: 3 })).toEqual({ start: 2, end: 3 });
    // A range only reaching into the block tracks just the lines it covers.
    expect(followRange(ops, { start: 1, end: 2 })).toEqual({ start: 1, end: 2 });
  });

  it('covers a removal gap inside the range', () => {
    // Old 3..4 removed; gap between new 2 and 3.
    const ops = opsOf('a\nb\nx\ny\nc\n', 'a\nb\nc\n');
    expect(followRange(ops, { start: 2, end: 3 })).toEqual({ start: 2, end: 5 });
  });

  it('returns null when the range was introduced by this diff', () => {
    const ops = opsOf('a\nb\n', 'a\nX\nY\nb\n');
    expect(followRange(ops, { start: 2, end: 3 })).toBeNull();
  });

  it('keeps the surviving part of a partially introduced range', () => {
    const ops = opsOf('a\nb\n', 'a\nX\nY\nb\n');
    // New 1 (old) + new 2..3 (introduced): only line 1 survives.
    expect(followRange(ops, { start: 1, end: 3 })).toEqual({ start: 1, end: 1 });
  });

  it('does not reach for a blank line that went away somewhere else', () => {
    const ops = opsOf('a\nb\nc\nd\ne\nf\n\ng\n', 'a\n\nb\nc\nd\ne\nf\ng\n');
    expect(followRange(ops, { start: 1, end: 3 })).toEqual({ start: 1, end: 2 });
  });

  it('follows an exact same-file move to its old position', () => {
    // Line b is carried to the bottom. Positional edge-mapping alone would treat
    // the new spot as introduced; following content tracks it to its old line.
    const ops = opsOf('a\nb\nc\nd\n', 'a\nc\nd\nb\n');
    expect(followRange(ops, { start: 4, end: 4 })).toEqual({ start: 2, end: 2 });
  });
});

describe('movedLinePairs', () => {
  /** The old number of each moved line by its new one. */
  const moves = (older: string[], newer: string[]): [number, number][] => [
    ...movedLinePairs(diffLines(older, newer)),
  ];

  it('leads each line of a moved block to its old place', () => {
    expect(moves(['', 'one', 'a', '', 'b', 'c'], ['a', 'b', 'c', '', 'one'])).toEqual([
      [4, 1],
      [5, 2],
    ]);
  });

  it('takes a block as a whole or not at all', () => {
    expect(moves(['one', 'two', 'a', 'b', 'c'], ['a', 'b', 'c', 'one', 'new'])).toEqual([]);
    expect(moves(['one', 'a', 'two', 'b', 'c'], ['a', 'b', 'c', 'one', 'two'])).toEqual([]);
  });

  it('takes blank lines and brackets only along with others', () => {
    expect(moves(['', '});', 'a', 'b', 'c'], ['a', 'b', 'c', '', '});'])).toEqual([]);
    expect(moves(['', 'é', 'a', 'b', 'c'], ['a', 'b', 'c', '', 'é'])).toEqual([
      [4, 1],
      [5, 2],
    ]);
    expect(moves(['7', '}', 'a', 'b', 'c'], ['a', 'b', 'c', '7', '}'])).toEqual([
      [4, 1],
      [5, 2],
    ]);
  });

  it('gives each old line a single new place', () => {
    expect(moves(['a', 'b', 'one', 'two'], ['one', 'two', 'a', 'two', 'b'])).toEqual([
      [1, 3],
      [2, 4],
    ]);
  });

  it('knows a block again that something else has taken the place of', () => {
    const ops: DiffOp[] = [
      { kind: 'remove', text: 'one', oldLine: 1 },
      { kind: 'add', text: 'new', newLine: 1 },
      { kind: 'remove', text: 'two', oldLine: 2 },
      { kind: 'equal', text: 'a', oldLine: 3, newLine: 2 },
      { kind: 'add', text: 'one', newLine: 3 },
      { kind: 'add', text: 'two', newLine: 4 },
    ];
    expect([...movedLinePairs(ops)]).toEqual([
      [3, 1],
      [4, 2],
    ]);
  });

  it('gets through a long text with changes everywhere', () => {
    // To pass all of the removed lines for each of the added ones takes half a minute.
    const older = Array.from({ length: 80_000 }, (_, i) => ['on', '}', 'off', '}'][i % 4]);
    const newer = Array.from({ length: 80_000 }, (_, i) => ['off', '}', 'on', '}'][i % 4]);
    const ops = older.flatMap((text, i): DiffOp[] =>
      text === newer[i]
        ? [{ kind: 'equal', text, oldLine: i + 1, newLine: i + 1 }]
        : [
            { kind: 'remove', text, oldLine: i + 1 },
            { kind: 'add', text: newer[i], newLine: i + 1 },
          ],
    );
    expect(movedLinePairs(ops).size).toBe(40_000);
  });
});

describe('hunkChangedRange', () => {
  function hunksOf(oldText: string, newText: string) {
    return computeFileDiff(oldText, newText).hunks;
  }

  it('covers exactly the added lines, not the context', () => {
    const [hunk] = hunksOf('a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nb\nc\nd\nX\nf\ng\nh\n');
    expect(hunk.header).toBe('@@ -2,7 +2,7 @@');
    expect(hunkChangedRange(hunk)).toEqual({ start: 5, end: 5 });
  });

  it('covers a replacement without reaching its neighbours', () => {
    const [hunk] = hunksOf('a\nb\nc\n', 'a\nX\nc\n');
    expect(hunkChangedRange(hunk)).toEqual({ start: 2, end: 2 });
  });

  it('covers the lines around a removal gap', () => {
    const [hunk] = hunksOf('a\nb\nc\nd\n', 'a\nd\n');
    // b and c were removed between new lines 1 and 2.
    expect(hunkChangedRange(hunk)).toEqual({ start: 1, end: 2 });
  });

  it('anchors a removal at the top of the file to line 1', () => {
    const [hunk] = hunksOf('x\na\nb\n', 'a\nb\n');
    expect(hunkChangedRange(hunk)).toEqual({ start: 1, end: 1 });
  });

  it('reaches one past the end for a removal at the bottom', () => {
    const [hunk] = hunksOf('a\nb\nx\n', 'a\nb\n');
    expect(hunkChangedRange(hunk)).toEqual({ start: 2, end: 3 });
  });

  it('spans all change runs of a merged hunk', () => {
    // Two edits two lines apart merge into one hunk (context 3).
    const [hunk] = hunksOf('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n');
    expect(hunkChangedRange(hunk)).toEqual({ start: 1, end: 5 });
  });

  it('keeps separate run ranges inside a merged hunk', () => {
    const [hunk] = hunksOf('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n');
    expect(hunkChangeRanges(hunk)).toEqual([
      { start: 1, end: 1 },
      { start: 5, end: 5 },
    ]);
  });

  it('handles a whole-file removal hunk', () => {
    const [hunk] = hunksOf('a\nb\n', '');
    expect(hunk.newCount).toBe(0);
    expect(hunkChangedRange(hunk)).toEqual({ start: 1, end: 1 });
  });
});

describe('hunkChangeRuns', () => {
  function runsOf(oldText: string, newText: string) {
    return hunkChangeRuns(computeFileDiff(oldText, newText).hunks[0]);
  }

  it('gives a pure removal an old-side range and a gap new-side range', () => {
    // b and c removed between the surviving a and d: the deletion can be traced
    // by the old lines 2..3 it removed, not just the new-side gap.
    expect(runsOf('a\nb\nc\nd\n', 'a\nd\n')).toEqual([
      { newRange: { start: 1, end: 2 }, oldRange: { start: 2, end: 3 } },
    ]);
  });

  it('leaves additions and replacements without an old-side range', () => {
    // Pure insertion of X — traced on the new side.
    expect(runsOf('a\nb\n', 'a\nX\nb\n')).toEqual([
      { newRange: { start: 2, end: 2 }, oldRange: null },
    ]);
    // Replacement b → B — the new line exists, so it is traced on the new side.
    expect(runsOf('a\nb\nc\n', 'a\nB\nc\n')).toEqual([
      { newRange: { start: 2, end: 2 }, oldRange: null },
    ]);
  });
});

describe('range tracking across versions (integration)', () => {
  it('follows a range through unrelated edits back to its origin', () => {
    // v1 → v2 introduces the block; v2 → v3 edits above it; v3 → v4 edits it.
    const v1 = 'top\nbottom\n';
    const v2 = 'top\nblock-1\nblock-2\nbottom\n';
    const v3 = 'TOP\ntop2\nblock-1\nblock-2\nbottom\n';
    const v4 = 'TOP\ntop2\nblock-1 edited\nblock-2\nbottom\n';

    // Anchor: the block at v4 (lines 3..4).
    let range: LineRange | null = { start: 3, end: 4 };
    const touched: string[] = [];

    const pairs: [string, string, string][] = [
      ['v4', v3, v4],
      ['v3', v2, v3],
      ['v2', v1, v2],
    ];
    for (const [name, older, newer] of pairs) {
      const ops = opsOf(older, newer);
      const regions = changeRegions(ops);
      if (regions.some((region) => regionTouchesRange(region, range!))) touched.push(name);
      range = followRange(ops, range!);
      if (!range) break;
    }

    // v3 only edited lines above the block — filtered out.
    expect(touched).toEqual(['v4', 'v2']);
    // The walk ended where the block was introduced.
    expect(range).toBeNull();
  });
});

describe('parseLineRange', () => {
  it('parses a single line', () => {
    expect(parseLineRange('18')).toEqual({ start: 18, end: 18 });
  });

  it('parses an inclusive span', () => {
    expect(parseLineRange('18-19')).toEqual({ start: 18, end: 19 });
  });

  it('rejects malformed, empty and inverted input', () => {
    expect(parseLineRange(undefined)).toBeNull();
    expect(parseLineRange('')).toBeNull();
    expect(parseLineRange('0')).toBeNull();
    expect(parseLineRange('abc')).toBeNull();
    expect(parseLineRange('19-18')).toBeNull();
    expect(parseLineRange('1-2-3')).toBeNull();
  });
});

describe('formatLineRange', () => {
  it('round-trips through parseLineRange', () => {
    for (const range of [
      { start: 1, end: 1 },
      { start: 18, end: 19 },
    ]) {
      expect(parseLineRange(formatLineRange(range))).toEqual(range);
    }
  });

  it('collapses a single-line range to one number', () => {
    expect(formatLineRange({ start: 7, end: 7 })).toBe('7');
    expect(formatLineRange({ start: 7, end: 9 })).toBe('7-9');
  });
});
