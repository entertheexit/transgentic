// Cookie presence alone cannot distinguish a live Gemini session from a signed-out one.
async function hasSignedInGeminiTab(extension, tabId) {
  const tabs = tabId === undefined
    ? await extension.tabs.query({ url: 'https://gemini.google.com/*' })
    : [{ id: tabId }];
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    try {
      const results = await extension.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          if (location.origin !== 'https://gemini.google.com') return false;
          const visible = element => element.getClientRects().length > 0 &&
            getComputedStyle(element).visibility === 'visible';
          const controls = Array.from(document.querySelectorAll(
            'a[aria-label*="Google Account" i], button[aria-label*="Google Account" i], [data-id="avatar-button"]'
          ));
          if (controls.some(visible)) return true;

          // The sidebar can render a second, unlabeled account link while the
          // labeled header link stays mounted but hidden. Ignore links in chats.
          return Array.from(document.querySelectorAll(
            '.mavatar-footer-row a[href^="https://accounts.google.com/SignOutOptions?"]'
          )).some(link => visible(link) &&
            !link.closest('model-response, user-query, [contenteditable]'));
        },
      });
      if (results.some(result => result.result === true)) return true;
    } catch {
      // An inaccessible or closed tab cannot prove sign-in.
    }
  }
  return false;
}
