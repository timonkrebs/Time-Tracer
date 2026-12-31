import { TestBed } from '@angular/core/testing';

import { AggregateInput, aggregateInsights } from '../util/analysis';
import { EMPTY_HISTORY } from '../util/history-dataset';
import { AnalysisRunner } from './analysis-runner';

const INPUT: AggregateInput = { history: EMPTY_HISTORY, sizes: new Map() };
/** The page cannot work with this one either. */
const UNUSABLE = { sizes: new Map() } as unknown as AggregateInput;

/** Stands in for the web worker, which jsdom does not have (`e2e/` runs the real one). */
class FakeWorker {
  onmessage!: (event: { data: unknown }) => void;
  onerror!: () => void;
  readonly requests: { id: number; input: AggregateInput }[] = [];

  postMessage(request: { id: number; input: AggregateInput }): void {
    this.requests.push(request);
  }
}

describe('AnalysisRunner', () => {
  let worker: FakeWorker;
  let runner: AnalysisRunner;

  beforeEach(() => {
    worker = new FakeWorker();
    vi.stubGlobal('Worker', function () {
      return worker;
    });
    runner = TestBed.inject(AnalysisRunner);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('gives each request the answer of the worker to it', async () => {
    const answers = [runner.run(INPUT), runner.run(INPUT), runner.run(INPUT)];
    const [one, two, three] = worker.requests;
    worker.onmessage({ data: { id: two.id, result: 'second' } });
    worker.onmessage({ data: { id: one.id, result: 'first' } });
    worker.onmessage({ data: { id: three.id, result: 'third' } });
    expect(await Promise.all(answers)).toEqual(['first', 'second', 'third']);
  });

  it('does the work of a request itself that the worker failed at', async () => {
    const answer = runner.run(INPUT);
    worker.onmessage({ data: { id: worker.requests[0].id, failed: true } });
    expect(await answer).toEqual(aggregateInsights(INPUT));
  });

  it('says so when it fails at the request as well', async () => {
    const answer = runner.run(UNUSABLE);
    worker.onmessage({ data: { id: worker.requests[0].id, failed: true } });
    await expect(answer).rejects.toThrow(TypeError);
  });

  it('goes on without a worker that broke down', async () => {
    const underWay = [runner.run(INPUT), runner.run(UNUSABLE)];
    worker.onerror();
    expect(await underWay[0]).toEqual(aggregateInsights(INPUT));
    await expect(underWay[1]).rejects.toThrow(TypeError);

    expect(await runner.run(INPUT)).toEqual(aggregateInsights(INPUT));
    await expect(runner.run(UNUSABLE)).rejects.toThrow(TypeError);
    expect(worker.requests).toHaveLength(2);
  });
});
