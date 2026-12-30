import {
  ApplicationConfig,
  provideBrowserGlobalErrorListeners,
  provideZonelessChangeDetection,
} from '@angular/core';
import {
  PreloadAllModules,
  provideRouter,
  withComponentInputBinding,
  withPreloading,
} from '@angular/router';

import { routes } from './app.routes';
import { AzdProvider } from './core/git/azd/azd-provider';
import { BitbucketCloudProvider } from './core/git/bitbucket/bitbucket-cloud-provider';
import { BitbucketServerProvider } from './core/git/bitbucket/bitbucket-server-provider';
import { GIT_PROVIDERS } from './core/git/git-provider';
import { GithubProvider } from './core/git/github/github-provider';
import { GitlabProvider } from './core/git/gitlab/gitlab-provider';
import { LocalGitProvider } from './core/git/local/local-provider';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZonelessChangeDetection(),
    provideRouter(
      routes,
      withComponentInputBinding(),
      // Once the first page is shown, the tab gets the others, too: after a deploy
      // the host no longer has the files of the build that is open here.
      withPreloading(PreloadAllModules),
    ),
    { provide: GIT_PROVIDERS, useExisting: GithubProvider, multi: true },
    { provide: GIT_PROVIDERS, useExisting: GitlabProvider, multi: true },
    { provide: GIT_PROVIDERS, useExisting: AzdProvider, multi: true },
    { provide: GIT_PROVIDERS, useExisting: BitbucketCloudProvider, multi: true },
    { provide: GIT_PROVIDERS, useExisting: BitbucketServerProvider, multi: true },
    { provide: GIT_PROVIDERS, useExisting: LocalGitProvider, multi: true },
  ],
};
