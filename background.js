chrome.runtime.onInstalled.addListener(() => {
  console.info('TanCrypt Auto Quest installed');
  try {
    chrome.action.setPopup({ popup: 'popup/popup.html' });
  } catch (error) {
    /* older Chromium builds */
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request) return false;

  if (request.action === 'getVersion') {
    const manifest = chrome.runtime.getManifest();
    sendResponse({ version: manifest.version });
    return false;
  }

  if (request.action === 'executeQuestCode') {
    if (!sender.tab || !sender.tab.id) {
      sendResponse({ success: false, error: 'No tab ID found' });
      return false;
    }

    const manifest = chrome.runtime.getManifest();
    chrome.scripting
      .executeScript({
        target: { tabId: sender.tab.id },
        func: (version) => {
          window.__QUEST_VERSION = version;
        },
        args: [manifest.version],
        world: 'MAIN',
      })
      .then(() =>
        chrome.scripting.executeScript({
          target: { tabId: sender.tab.id },
          files: ['quest-code.js'],
          world: 'MAIN',
        }),
      )
      .then(() => {
        sendResponse({ success: true });
      })
      .catch((error) => {
        console.error('Error injecting quest code:', error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  return false;
});
