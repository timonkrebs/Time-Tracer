import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: '',
    loadComponent: () => import('./features/loader/loader-page').then((m) => m.LoaderPage),
    title: 'Time Tracer',
  },
  // The viewer routes set no `title`: the router would re-apply a static one
  // on every query-param navigation; the viewer names the tab itself.
  {
    // Query params: `ref` (branch/tag/sha), `path` (selected file),
    // `at` (time travel), `view` (file/diff), `blame=0` (annotations off),
    // `line`, `insights=1` (Insights view), `graph=1` (Branch Explorer).
    path: 'r/:owner/:repo',
    loadComponent: () => import('./features/viewer/viewer-page').then((m) => m.ViewerPage),
    data: { provider: 'github' },
  },
  {
    path: 'gl/:owner/:repo',
    loadComponent: () => import('./features/viewer/viewer-page').then((m) => m.ViewerPage),
    data: { provider: 'gitlab' },
  },
  {
    path: 'azd/:owner/:repo',
    loadComponent: () => import('./features/viewer/viewer-page').then((m) => m.ViewerPage),
    data: { provider: 'azd' },
  },
  {
    // Bitbucket Cloud (bitbucket.org). `:owner` is the workspace id.
    path: 'bb/:owner/:repo',
    loadComponent: () => import('./features/viewer/viewer-page').then((m) => m.ViewerPage),
    data: { provider: 'bitbucket' },
  },
  {
    // Bitbucket Server / Data Center. `:owner` is the project key; the instance
    // origin travels in the `host` query param (also used by GitHub Enterprise
    // on `r/…` and self-hosted GitLab on `gl/…`).
    path: 'bbs/:owner/:repo',
    loadComponent: () => import('./features/viewer/viewer-page').then((m) => m.ViewerPage),
    data: { provider: 'bitbucket-server' },
  },
  {
    path: 'local/:repo',
    loadComponent: () => import('./features/viewer/viewer-page').then((m) => m.ViewerPage),
    data: { provider: 'local', owner: 'local' },
  },
  {
    path: '**',
    redirectTo: '',
  },
];
