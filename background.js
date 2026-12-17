importScripts('injected.js', 'collector-core.js', 'collector.js');
try {
  globalThis.TCQCollector.init();
} catch (error) {
  console.error('Collector init failed:', error);
}

chrome.runtime.onInstalled.addListener(() => {
  console.info('TanCrypt Auto Quest installed');
  try {
    chrome.action.setPopup({ popup: 'popup/popup.html' });
  } catch (error) {
    /* older Chromium builds */
  }
});

const ALLOWED_BRIDGE_HOST_SUFFIX = '.discordsays.com';
let nextBridgeRuleId = 900000;

function nextRuleId() {
  nextBridgeRuleId = nextBridgeRuleId >= 999999 ? 900000 : nextBridgeRuleId + 1;
  return nextBridgeRuleId;
}

async function parseResponseBody(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      return text;
    }
  } catch (error) {
    return null;
  }
}

function validateDiscordSaysPayload(payload) {
  if (!payload || typeof payload !== 'object') return 'Missing request payload.';
  const appId = String(payload.appId || '');
  if (!/^\d{5,25}$/.test(appId)) return 'Invalid application id.';
  const questId = String(payload.questId || '');
  if (!/^\d{5,25}$/.test(questId)) return 'Invalid quest id.';

  let expectedPrefix = `https://${appId}${ALLOWED_BRIDGE_HOST_SUFFIX}/`;
  if (typeof payload.referrer !== 'string' || !payload.referrer.startsWith(expectedPrefix)) {
    return 'Invalid referrer.';
  }

  if (payload.stage === 'authorize') {
    if (typeof payload.code !== 'string' || !payload.code || payload.code.length > 4096) {
      return 'Invalid authorization code.';
    }
    return null;
  }

  if (payload.stage === 'progress') {
    if (typeof payload.token !== 'string' || !payload.token || payload.token.length > 16384) {
      return 'Invalid activity session token.';
    }
    const target = Number(payload.target);
    if (!Number.isFinite(target) || target <= 0 || target > 1000000) {
      return 'Invalid progress target.';
    }
    return null;
  }

  return 'Unknown bridge request.';
}

async function handleDiscordSaysRequest(payload) {
  const validationError = validateDiscordSaysPayload(payload);
  if (validationError) {
    return { ok: false, error: validationError };
  }

  const appId = String(payload.appId);
  const stage = payload.stage;
  const origin = `https://${appId}${ALLOWED_BRIDGE_HOST_SUFFIX}`;
  const url =
    stage === 'authorize'
      ? `${origin}/.proxy/acf/authorize`
      : `${origin}/.proxy/acf/quest/progress`;
  const body =
    stage === 'authorize'
      ? { code: payload.code }
      : { progress: Math.ceil(Number(payload.target)), quest_id: String(payload.questId) };
  const headers = {
    'Content-Type': 'application/json',
    'X-Auth-Token': stage === 'progress' ? payload.token : '',
    'X-Discord-Quest-ID': String(payload.questId),
  };

  const ruleId = nextRuleId();
  const urlFilter = `||${appId}${ALLOWED_BRIDGE_HOST_SUFFIX}/.proxy/acf/`;
  let ruleAdded = false;

  try {
    // Activity endpoints require the request to look like it came from the
    // activity iframe. The service worker bypasses page CSP, and a temporary
    // DNR rule lets us set the Referer header that fetch() otherwise forbids.
    const makeRule = (includeOrigin) => ({
      id: ruleId,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Referer', operation: 'set', value: payload.referrer },
          ...(includeOrigin ? [{ header: 'Origin', operation: 'set', value: origin }] : []),
        ],
      },
      condition: {
        urlFilter,
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    });
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [makeRule(true)],
      });
    } catch (error) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [makeRule(false)],
      });
    }
    ruleAdded = true;

    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers,
      body: JSON.stringify(body),
    });
    const parsed = await parseResponseBody(response);
    return {
      ok: response.ok,
      status: response.status,
      body: parsed,
    };
  } catch (error) {
    return {
      ok: false,
      error: (error && error.message) || String(error),
    };
  } finally {
    if (ruleAdded) {
      try {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
      } catch (error) {
        /* rule cleanup is best effort */
      }
    }
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request) return false;

  if (request.action === 'getVersion') {
    const manifest = chrome.runtime.getManifest();
    sendResponse({ version: manifest.version });
    return false;
  }

  if (request.action === 'discordSaysRequest') {
    handleDiscordSaysRequest(request.payload)
      .then((result) => sendResponse(result))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: (error && error.message) || 'Activity bridge failed.',
        });
      });
    return true;
  }

  if (request.action === 'reloadExtension') {
    sendResponse({ ok: true });
    setTimeout(() => {
      try {
        chrome.runtime.reload();
      } catch (error) {
        console.error('Could not reload extension:', error);
      }
    }, 80);
    return false;
  }

  if (request.action === 'executeQuestCode') {
    if (!sender.tab || !sender.tab.id) {
      sendResponse({ success: false, error: 'No tab ID found' });
      return false;
    }

    // Never pass a `func` closure that references outer variables: Chrome
    // serializes the function source, and the obfuscator rewrites those outer
    // references into undefined identifiers. Inject real files instead.
    chrome.scripting
      .executeScript({
        target: { tabId: sender.tab.id },
        files: [
          'version.js',
          'quest-code-core.js',
          'quest-code-runners.js',
          'quest-code.js',
        ],
        world: 'MAIN',
      })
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
