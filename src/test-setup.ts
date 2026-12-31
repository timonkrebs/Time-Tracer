// Node 25 and newer have a `localStorage` of their own, which hides the one of jsdom.
declare const jsdom: { window: Window };
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: jsdom.window.localStorage,
});
