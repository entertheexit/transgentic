import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { observeMediaOverlay } from '../src/main/webviews/mediaOverlay.js';

it('dismisses only embedded announcements on the recipe origin, once per control', () => {
  const origin = 'https://example.org';
  const rule = { frame: 'iframe.notice', container: '.overlay', close: '.close', confirmText: 'Exit' };
  const button = (innerText: string) => ({
    innerText, click: vi.fn(), matches: (selector: string) => selector === '.close' && !innerText,
    getClientRects: () => [1],
  });
  const close = button('');
  const keep = button('Keep watching');
  const exit = button('Exit');
  const actions = [close, keep];
  class Frame {
    closest(selector: string) {
      return selector === rule.container ? { querySelectorAll: () => actions } : null;
    }
  }
  let mutate = () => {};
  const context = {
    location: { origin }, HTMLIFrameElement: Frame,
    document: {
      querySelector: () => null,
      querySelectorAll: (selector: string) => selector === rule.frame ? [new Frame()] : [],
    },
    getComputedStyle: () => ({ visibility: 'visible' }),
    setTimeout: (callback: () => void) => callback(),
    MutationObserver: class {
      constructor(callback: () => void) { mutate = callback; }
      observe() {}
    },
  };
  const install = runInNewContext('(' + observeMediaOverlay.toString() + ')', context);
  install('https://other.example.org', rule);
  expect(close.click).not.toHaveBeenCalled();
  install(origin, rule);
  mutate();
  expect(close.click).toHaveBeenCalledTimes(1);
  actions.push(exit);
  mutate();
  mutate();
  expect(exit.click).toHaveBeenCalledTimes(1);
  expect(keep.click).not.toHaveBeenCalled();
});
