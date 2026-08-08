import { TestBed } from '@angular/core/testing';

import { RepoProviderError } from '../../models';
import { FsLike } from './fsa-fs';
import { LocalRepos } from './local-repos';

describe('LocalRepos', () => {
  let repos: LocalRepos;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    repos = TestBed.inject(LocalRepos);
  });

  it('serves a registered fs and reports it connected', () => {
    const fs = {} as FsLike;
    repos.register('memoizr', fs);
    expect(repos.isConnected('memoizr')).toBe(true);
    expect(repos.fsFor('memoizr')).toBe(fs);
  });

  it('throws a disconnected error for an unregistered folder', () => {
    expect(repos.isConnected('gone')).toBe(false);
    try {
      repos.fsFor('gone');
      expect.unreachable('fsFor should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(RepoProviderError);
      expect((error as RepoProviderError).kind).toBe('disconnected');
      expect((error as RepoProviderError).message).toContain('Reconnect folder');
    }
  });

  it('resolves reconnect to false when no handle is stored', async () => {
    // jsdom has no IndexedDB, which doubles as the storage-unavailable path.
    await expect(repos.reconnect('memoizr')).resolves.toBe(false);
    await expect(repos.hasStoredHandle('memoizr')).resolves.toBe(false);
    await expect(repos.preload('memoizr')).resolves.toBe(false);
  });
});
