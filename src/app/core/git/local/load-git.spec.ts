describe('loadGit', () => {
  afterEach(() => {
    vi.doUnmock('isomorphic-git');
    vi.resetModules();
  });

  it('says what is wrong when the library cannot be loaded, and asks for it again', async () => {
    vi.resetModules(); // the module remembers the library, and other specs have loaded it
    const { loadGit } = await import('./local-provider');
    vi.doMock('isomorphic-git', () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    await expect(loadGit()).rejects.toMatchObject({
      kind: 'network',
      message: expect.stringContaining('reload the page'),
    });

    vi.doUnmock('isomorphic-git');
    expect(await loadGit()).toHaveProperty('resolveRef');
  });
});
