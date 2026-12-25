import { ApplicationRef } from '@angular/core';
import { Router } from '@angular/router';

/**
 * Has the service worker (`public/sw.js`) keep this build for starts without a network.
 * It is told of the files only when every page of the app is loaded: a build that lacks
 * one must not take the place of the complete one before.
 */
export async function keepForOffline(
  app: ApplicationRef,
  workers: ServiceWorkerContainer,
): Promise<void> {
  await app.whenStable();
  const router = app.injector.get(Router);
  if (!router.navigated) return; // the first page could not be loaded
  await Promise.all(router.config.map((route) => route.loadComponent?.()));

  // The stylesheet does not hold up the app, so it may still be on its way.
  if (document.readyState !== 'complete') {
    await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
  }

  await workers.register('sw.js');
  const files = performance
    .getEntriesByType('resource')
    .map(({ name }) => name)
    .filter((name) => name.startsWith(location.origin) && /\.(js|css)$/.test(name));
  (await workers.ready).active?.postMessage(files);
}
