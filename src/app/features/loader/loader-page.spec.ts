import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { AccessTokens } from '../../core/git/access-tokens';
import { GIT_PROVIDERS } from '../../core/git/git-provider';
import { GithubProvider } from '../../core/git/github/github-provider';
import { GitlabProvider } from '../../core/git/gitlab/gitlab-provider';
import { AzdProvider } from '../../core/git/azd/azd-provider';
import { LocalRepos } from '../../core/git/local/local-repos';
import { RepoProviderError } from '../../core/models';
import { RecentRepos } from '../../core/store/recent-repos';
import { LoaderPage } from './loader-page';

describe('LoaderPage', () => {
  let fixture: ComponentFixture<LoaderPage>;
  let navigateSpy: ReturnType<typeof vi.spyOn>;
  let resolveRefPathSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [LoaderPage],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: GIT_PROVIDERS, useExisting: GithubProvider, multi: true },
        { provide: GIT_PROVIDERS, useExisting: GitlabProvider, multi: true },
        { provide: GIT_PROVIDERS, useExisting: AzdProvider, multi: true },
      ],
    }).compileComponents();

    navigateSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    resolveRefPathSpy = vi
      .spyOn(TestBed.inject(GithubProvider), 'resolveRefPath')
      .mockResolvedValue(null);
    fixture = TestBed.createComponent(LoaderPage);
    await fixture.whenStable();
  });

  function enter(value: string): void {
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }

  async function submit(): Promise<void> {
    const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
  }

  async function openTokens(): Promise<HTMLElement> {
    const element = fixture.nativeElement as HTMLElement;
    const toggle = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Personal access tokens'),
    )!;
    toggle.click();
    await fixture.whenStable();
    return element;
  }

  /** Types into a field the way a user does: one `input` event per state. */
  async function type(input: HTMLInputElement, ...states: string[]): Promise<void> {
    for (const state of states) {
      input.value = state;
      input.dispatchEvent(new Event('input'));
      await fixture.whenStable();
    }
  }

  /** Leaves a field (or presses Enter): the browser fires `change` for new text. */
  async function commit(input: HTMLInputElement): Promise<void> {
    input.dispatchEvent(new Event('change'));
    await fixture.whenStable();
  }

  /** A tap: `change` and `click` arrive together, with nothing drawn in between. */
  async function tapClear(input: HTMLInputElement, name: string): Promise<void> {
    input.dispatchEvent(new Event('change'));
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>(`[aria-label="Clear ${name} token"]`)!
      .click();
    await fixture.whenStable();
  }

  const TOKEN_FIELDS = [
    ['github', 'GitHub'],
    ['gitlab', 'GitLab'],
    ['bitbucket', 'Bitbucket'],
    ['azd', 'Azure DevOps'],
  ];

  it('navigates to the viewer for a valid repository URL', async () => {
    enter('https://github.com/angular/angular/tree/main/packages');
    await submit();

    expect(navigateSpy).toHaveBeenCalledWith(['/r', 'angular', 'angular'], {
      queryParams: { ref: 'main', path: 'packages' },
    });
  });

  it('re-splits branch names containing slashes via the provider', async () => {
    resolveRefPathSpy.mockResolvedValue({ ref: 'claude/brave-hamilton' });

    enter('https://github.com/timonkrebs/Time-Tracer/tree/claude/brave-hamilton');
    await submit();

    expect(resolveRefPathSpy).toHaveBeenCalledWith(
      { provider: 'github', owner: 'timonkrebs', repo: 'Time-Tracer' },
      'claude/brave-hamilton',
    );
    expect(navigateSpy).toHaveBeenCalledWith(['/r', 'timonkrebs', 'Time-Tracer'], {
      queryParams: { ref: 'claude/brave-hamilton' },
    });
  });

  it('stays and says why when the branch of a link cannot be looked up', async () => {
    resolveRefPathSpy.mockRejectedValue(new RepoProviderError('limit reached', 'rate-limited'));

    enter('https://github.com/acme/rocket/tree/feature/foo/src/a.ts');
    await submit();

    expect(navigateSpy).not.toHaveBeenCalled();
    const message = () => (fixture.nativeElement as HTMLElement).querySelector('[role="alert"]');
    expect(message()?.textContent).toContain('limit reached');

    // Gone while it is looked up again, or else nobody would notice the second failure.
    let refuse!: (error: Error) => void;
    resolveRefPathSpy.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    await submit();
    expect(message()).toBeNull();
    refuse(new RepoProviderError('still reached', 'rate-limited'));
    await vi.waitFor(() => expect(message()?.textContent).toContain('still reached'));
  });

  it('does not come back for a link that is looked up when the page has been left', async () => {
    let answer!: (resolved: null) => void;
    resolveRefPathSpy.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    enter('https://github.com/acme/rocket/tree/feature/foo');
    const form = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit'));

    fixture.destroy(); // by the time of the answer, the reader may be back on another start page
    answer(null);
    await new Promise((resolve) => setTimeout(resolve));

    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('skips ref resolution for unambiguous URLs', async () => {
    enter('https://github.com/a/b/tree/main');
    await submit();

    expect(resolveRefPathSpy).not.toHaveBeenCalled();
    expect(navigateSpy).toHaveBeenCalledWith(['/r', 'a', 'b'], { queryParams: { ref: 'main' } });
  });

  it('skips ref resolution for full commit shas', async () => {
    const sha = 'a'.repeat(40);
    enter(`https://github.com/a/b/tree/${sha}/src`);
    await submit();

    expect(resolveRefPathSpy).not.toHaveBeenCalled();
    expect(navigateSpy).toHaveBeenCalledWith(['/r', 'a', 'b'], {
      queryParams: { ref: sha, path: 'src' },
    });
  });

  it('routes GitLab URLs to the GitLab viewer', async () => {
    enter('https://gitlab.com/gitlab-org/gitlab.git');
    await submit();

    expect(navigateSpy).toHaveBeenCalledWith(['/gl', 'gitlab-org', 'gitlab'], {
      queryParams: {},
    });
  });

  it('routes Azure DevOps URLs to the AZD viewer', async () => {
    enter('https://dev.azure.com/fhnw/Services/_git/A1418-CIT.IAM.EBC/pullrequest/13619');
    await submit();

    expect(navigateSpy).toHaveBeenCalledWith(['/azd', 'fhnw/Services', 'A1418-CIT.IAM.EBC'], {
      queryParams: {},
    });
  });

  it('shows an error for unparseable input', async () => {
    enter('definitely not a repo');
    await submit();

    expect(navigateSpy).not.toHaveBeenCalled();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'does not look like a hosted repository',
    );
  });

  it('opens a self-hosted instance with the host query param', async () => {
    const element = fixture.nativeElement as HTMLElement;
    const toggle = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Self-hosted / custom instance'),
    )!;
    toggle.click();
    await fixture.whenStable();

    const host = element.querySelector<HTMLInputElement>('#custom-host')!;
    host.value = 'https://github.example.com';
    host.dispatchEvent(new Event('input'));
    const repo = element.querySelector<HTMLInputElement>('#custom-repo')!;
    repo.value = 'acme/rocket';
    repo.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const open = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Open instance repository'),
    )!;
    open.click();
    await fixture.whenStable();

    expect(navigateSpy).toHaveBeenCalledWith(['/r', 'acme', 'rocket'], {
      queryParams: { host: 'https://github.example.com' },
    });
  });

  it('rejects a dangerous instance URL instead of navigating', async () => {
    const element = fixture.nativeElement as HTMLElement;
    const toggle = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Self-hosted / custom instance'),
    )!;
    toggle.click();
    await fixture.whenStable();

    const host = element.querySelector<HTMLInputElement>('#custom-host')!;
    host.value = "javascript:alert('xss')";
    host.dispatchEvent(new Event('input'));
    const repo = element.querySelector<HTMLInputElement>('#custom-repo')!;
    repo.value = 'acme/rocket';
    repo.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const open = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Open instance repository'),
    )!;
    open.click();
    await fixture.whenStable();

    expect(navigateSpy).not.toHaveBeenCalled();
    expect(element.textContent).toContain('private-network and metadata addresses are not allowed');
  });

  it('refuses a private-network instance host without navigating', async () => {
    const element = fixture.nativeElement as HTMLElement;
    const toggle = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Self-hosted / custom instance'),
    )!;
    toggle.click();
    await fixture.whenStable();

    const host = element.querySelector<HTMLInputElement>('#custom-host')!;
    host.value = 'http://192.168.1.1';
    host.dispatchEvent(new Event('input'));
    const repo = element.querySelector<HTMLInputElement>('#custom-repo')!;
    repo.value = 'acme/rocket';
    repo.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const open = Array.from(element.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Open instance repository'),
    )!;
    open.click();
    await fixture.whenStable();

    expect(navigateSpy).not.toHaveBeenCalled();
    expect(element.textContent).toContain('private-network and metadata addresses are not allowed');
  });

  it('shows an error for empty input', async () => {
    await submit();

    expect(navigateSpy).not.toHaveBeenCalled();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Paste a repository URL');
  });

  it('stores personal access tokens typed into the tokens section', async () => {
    const element = await openTokens();

    const githubInput = element.querySelector<HTMLInputElement>('#github-token')!;
    await type(githubInput, ' ghp_secret ');
    await commit(githubInput);
    const azdInput = element.querySelector<HTMLInputElement>('#azd-token')!;
    await type(azdInput, 'azd-pat');
    await commit(azdInput);

    const tokens = TestBed.inject(AccessTokens);
    expect(tokens.tokenFor('github')).toBe('ghp_secret');
    expect(tokens.tokenFor('azd')).toBe('azd-pat');
    expect(localStorage.getItem('time-tracer.token.github')).toBe('ghp_secret');
  });

  it.each(TOKEN_FIELDS)(
    'stores no half-typed token of %s: deleting it again leaves nothing',
    async (id, name) => {
      const element = await openTokens();

      const input = element.querySelector<HTMLInputElement>(`#${id}-token`)!;
      await type(input, 'g', 'gh', 'ghp', 'gh', 'g', '');

      expect(TestBed.inject(AccessTokens).tokenFor(id)).toBe('');
      expect(localStorage.getItem(`time-tracer.token.${id}`)).toBeNull();
      expect(element.querySelector(`[aria-label="Clear ${name} token"]`)).toBeNull();
    },
  );

  it.each(TOKEN_FIELDS)('"Clear" for %s also empties its field', async (id, name) => {
    const tokens = TestBed.inject(AccessTokens);
    tokens.setToken(id, 'stored');
    const input = (await openTokens()).querySelector<HTMLInputElement>(`#${id}-token`)!;

    await type(input, 'typed');
    await tapClear(input, name);

    expect(input.value).toBe('');
    expect(tokens.tokenFor(id)).toBe('');
  });

  it('takes a token from a password manager that only reports `change`', async () => {
    const element = await openTokens();
    const input = element.querySelector<HTMLInputElement>('#github-token')!;
    input.value = 'filled in';
    await commit(input);
    expect(TestBed.inject(AccessTokens).tokenFor('github')).toBe('filled in');

    element.querySelector<HTMLButtonElement>('[aria-label="Clear GitHub token"]')!.click();
    await fixture.whenStable();
    expect(input.value).toBe('');
  });

  it('keeps the stored token when a replacement is typed and deleted again', async () => {
    const tokens = TestBed.inject(AccessTokens);
    tokens.setToken('github', 'ghp_stored');
    const element = await openTokens();

    await type(element.querySelector<HTMLInputElement>('#github-token')!, 'g', '');

    expect(tokens.tokenFor('github')).toBe('ghp_stored');
  });

  describe('token of a self-hosted instance', () => {
    const KEY = 'time-tracer.token.https://git.example.com';
    const stored = (): string[] =>
      Object.keys(localStorage).filter((key) => key.startsWith('time-tracer.token.'));
    const field = (id: string): HTMLInputElement =>
      fixture.nativeElement.querySelector(`#custom-${id}`);
    const enter = async (host: string, token: string): Promise<void> => {
      const before = stored();
      await type(field('host'), host);
      await type(field('token'), token);
      expect(stored()).toEqual(before); // it may be half typed
      await commit(field('token'));
    };

    beforeEach(async () => {
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button'))
        .find((b) => (b.textContent ?? '').includes('Self-hosted'))!
        .click();
      await fixture.whenStable();
    });

    it('belongs to the address it was entered for, and to no other', async () => {
      TestBed.inject(AccessTokens).setToken('https://git.example.org', 'of another one');
      await enter('git.example.com', 'secret');

      for (const [host, shown] of [
        ['https://Git.example.com/', 'secret'], // the same in another spelling
        ['git.example.org', ''],
        ['git.example.com', 'secret'],
        ['git.example.net', ''],
      ]) {
        await type(field('host'), host);
        expect(field('token').value).toBe(shown);
      }

      await type(field('repo'), 'acme/rocket');
      field('repo').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await fixture.whenStable();
      expect(navigateSpy).toHaveBeenCalled();
      expect(stored().map((key) => [key, localStorage.getItem(key)])).toEqual([
        ['time-tracer.token.https://git.example.org', 'of another one'],
        [KEY, 'secret'],
      ]);
    });

    it('is not stored for an address that is not allowed, nor for the next one', async () => {
      await enter('http://localhost:3000', 'secret');
      expect(stored()).toEqual([]);

      await type(field('host'), 'git.example.com');
      expect(field('token').value).toBe('');
      expect(stored()).toEqual([]);
    });

    it('is removed with the explicit Clear control', async () => {
      TestBed.inject(AccessTokens).setToken('https://git.example.com', 'stored');
      await type(field('host'), 'git.example.com');
      await type(field('token'), 'typed');
      await tapClear(field('token'), 'instance');

      expect(field('token').value).toBe('');
      expect(stored()).toEqual([]);
    });

    it.each(['newer', null])('leaves alone what another tab stores since: %s', async (token) => {
      await enter('git.example.com', 'secret');
      if (token) localStorage.setItem(KEY, token);
      else localStorage.removeItem(KEY);

      document.dispatchEvent(new Event('visibilitychange'));
      await type(field('host'), 'git.example.org');
      fixture.destroy();
      expect(localStorage.getItem(KEY)).toBe(token);
    });
  });

  it('never renders a stored token back into the field, yet keeps it usable', async () => {
    // A token saved on a previous visit, then the page is re-created (revisit).
    TestBed.inject(AccessTokens).setToken('github', 'ghp_storedsecret');
    fixture = TestBed.createComponent(LoaderPage);
    await fixture.whenStable();
    const element = await openTokens();

    const githubInput = element.querySelector<HTMLInputElement>('#github-token')!;
    // Write-only: the secret is never placed in the DOM…
    expect(githubInput.value).toBe('');
    expect(githubInput.type).toBe('password');
    // …yet the saved state is surfaced so the token stays usable and clearable.
    expect(element.querySelector('[aria-label="Clear GitHub token"]')).not.toBeNull();
  });

  it('removes a stored token only through the explicit Clear control', async () => {
    const tokens = TestBed.inject(AccessTokens);
    tokens.setToken('github', 'ghp_stored');
    fixture = TestBed.createComponent(LoaderPage);
    await fixture.whenStable();
    const element = await openTokens();

    // Emptying a write-only field must not silently drop the saved token.
    const githubInput = element.querySelector<HTMLInputElement>('#github-token')!;
    await type(githubInput, '');
    await commit(githubInput);
    expect(tokens.tokenFor('github')).toBe('ghp_stored');

    const clear = element.querySelector<HTMLButtonElement>('[aria-label="Clear GitHub token"]')!;
    clear.click();
    await fixture.whenStable();
    expect(tokens.tokenFor('github')).toBe('');
    expect(localStorage.getItem('time-tracer.token.github')).toBeNull();
    expect(element.querySelector('[aria-label="Clear GitHub token"]')).toBeNull();
  });

  it.each([false, true])('opens a folder once it is reconnected (page left: %s)', async (left) => {
    const folder = { provider: 'local', owner: 'local', repo: 'demo', description: null };
    TestBed.inject(RecentRepos).record(folder);
    await fixture.whenStable();
    let answer!: (connected: boolean) => void;
    vi.spyOn(TestBed.inject(LocalRepos), 'reconnect').mockReturnValue(
      new Promise((resolve) => (answer = resolve)),
    );
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button'))
      .find((b) => (b.textContent ?? '').includes('demo'))!
      .click();

    if (left) fixture.destroy();
    answer(true);
    await new Promise((resolve) => setTimeout(resolve));

    expect(navigateSpy.mock.calls).toEqual(left ? [] : [[['/local', 'demo']]]);
  });

  it('keeps the URL button label while a folder pick is in flight', async () => {
    const picker = window as unknown as { showDirectoryPicker?: () => Promise<unknown> };
    let rejectPick!: (reason: unknown) => void;
    picker.showDirectoryPicker = () => new Promise((_, reject) => (rejectPick = reject));
    try {
      const local = TestBed.createComponent(LoaderPage);
      await local.whenStable();
      const element = local.nativeElement as HTMLElement;
      const folder = Array.from(element.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('local repository folder'),
      )!;
      const urlOpen = element.querySelector<HTMLButtonElement>('button[type="submit"]')!;

      folder.click();
      await local.whenStable();
      // Parallel opens stay blocked, but the URL button keeps its own label —
      // the folder pick must not relabel it "Opening…".
      expect(urlOpen.disabled).toBe(true);
      expect(urlOpen.textContent).not.toContain('Opening…');

      rejectPick({ name: 'AbortError' }); // the user closes the picker
      await vi.waitFor(async () => {
        await local.whenStable();
        expect(urlOpen.disabled).toBe(false);
      });
    } finally {
      delete picker.showDirectoryPicker;
    }
  });
});
