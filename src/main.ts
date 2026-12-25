import { isDevMode } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';

import { App } from './app/app';
import { appConfig } from './app/app.config';
import { keepForOffline } from './app/core/offline';

bootstrapApplication(App, appConfig)
  .then((app) => {
    // Production builds only, so the dev server is never shadowed by a cache.
    if (isDevMode() || !('serviceWorker' in navigator)) return;
    void keepForOffline(app, navigator.serviceWorker).catch(() => {
      // PWA support is progressive enhancement — ignore registration failures.
    });
  })
  .catch((err) => console.error(err));
