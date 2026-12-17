import type { WebContents } from 'electron';
import type { CustomRecipe } from '../../shared/types/recipe.js';

type Overlay = NonNullable<CustomRecipe['mediaOverlay']>;

// Serialized into the provider document. Never enter a frame or click outside its overlay.
export function observeMediaOverlay(origin: string, rule: Overlay) {
  if (location.origin !== origin) return;
  const clicked = new WeakSet<HTMLButtonElement>();
  function visible(button: HTMLButtonElement) {
    return !button.disabled && button.getClientRects().length > 0 &&
      getComputedStyle(button).visibility === 'visible';
  }

  function dismiss() {
    for (const frame of document.querySelectorAll(rule.frame)) {
      if (!(frame instanceof HTMLIFrameElement)) continue;
      const overlay = frame.closest(rule.container);
      if (!overlay || overlay === document.body || overlay === document.documentElement) continue;
      const buttons = Array.from(overlay.querySelectorAll('button')).filter(visible);
      const confirm = buttons.find(button => button.innerText.trim() === rule.confirmText);
      const target = confirm ?? buttons.find(button => button.matches(rule.close));
      if (!target || clicked.has(target)) continue;
      clicked.add(target);
      target.click();
    }
  }

  try {
    // Validate selectors before starting a long-lived observer.
    for (const selector of [rule.frame, rule.container, rule.close]) document.querySelector(selector);
  } catch {
    return;
  }
  let scheduled = false;
  new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      dismiss();
    }, 100);
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'hidden', 'disabled'] });
  dismiss();
}

const watched = new WeakSet<WebContents>();

export function watchMediaOverlay(view: WebContents, recipe: CustomRecipe) {
  if (!recipe.mediaOverlay || watched.has(view)) return;
  const origin = new URL(recipe.url || 'https://' + recipe.domainMatch).origin;
  const script = `(${observeMediaOverlay.toString()})(${JSON.stringify(origin)}, ${JSON.stringify(recipe.mediaOverlay)})`;
  const install = () => {
    if (!view.isDestroyed()) void view.executeJavaScript(script).catch(() => {});
  };
  watched.add(view);
  view.on('dom-ready', install);
  if (!view.isLoadingMainFrame()) install();
}
