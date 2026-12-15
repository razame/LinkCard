const CONCURRENCY_LIMIT = 1;
let isRunning = false;
let currentStatusText = 'Select a .txt file, open your LinkedIn Connections page, and click Start.';

function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('LiScraperFileDB', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('handles');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getStoredFileHandle() {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readonly');
    const req = tx.objectStore('handles').get('outputFile');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function appendJsonToFile(fileHandle, jsonObject) {
  const file = await fileHandle.getFile();
  const writable = await fileHandle.createWritable({ keepExistingData: true });
  const jsonLine = JSON.stringify(jsonObject) + '\n';
  await writable.write({
    type: 'write',
    position: file.size,
    data: jsonLine,
  });
  await writable.close();
}

async function syncState(running, text) {
  isRunning = running;
  currentStatusText = text;
  await chrome.storage.local.set({ isRunning, statusText: currentStatusText });
  chrome.runtime
    .sendMessage({
      type: 'STATE_UPDATE',
      isRunning,
      statusText: currentStatusText,
    })
    .catch(() => {});
}

chrome.runtime.onStartup.addListener(async () => {
  await syncState(false, 'Select a .txt file, open your LinkedIn Connections page, and click Start.');
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === 'GET_STATUS') {
    chrome.storage.local.get(['isRunning', 'statusText'], (data) => {
      sendResponse({
        isRunning: Boolean(data.isRunning ?? isRunning),
        statusText: data.statusText || currentStatusText,
      });
    });
    return true;
  }

  if (msg.action === 'STOP_SCRAPE') {
    isRunning = false;
    syncState(false, 'Stopping after current profile finishes...');
    return;
  }

  if (msg.action === 'INITIATE_RUN' && !isRunning) {
    startFullWorkflow(msg.tabId, msg.shouldAutoScroll);
  }
});

async function startFullWorkflow(connectionsTabId, shouldAutoScroll) {
  const fileHandle = await getStoredFileHandle();
  if (!fileHandle) {
    await syncState(false, 'No output file found. Please select a .txt file first.');
    return;
  }

  await syncState(
    true,
    shouldAutoScroll
      ? 'Auto-scrolling Connections page to load profiles...'
      : 'Scanning loaded connections on page...'
  );

  let profileUrls = [];

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: connectionsTabId },
      args: [shouldAutoScroll],
      func: async (autoScroll) => {
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));

        if (autoScroll) {
          let lastCount = 0;
          let stagnantRounds = 0;

          while (stagnantRounds < 3) {
            window.scrollTo(0, document.documentElement.scrollHeight);
            const mainContainer = document.querySelector('main');
            if (mainContainer) mainContainer.scrollTop = mainContainer.scrollHeight;

            const cards = document.querySelectorAll('a[href*="/in/"]');
            if (cards.length > 0) {
              cards[cards.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' });
            }

            const showMoreBtn = Array.from(document.querySelectorAll('button')).find((b) =>
              b.innerText.trim().toLowerCase().includes('show more results')
            );
            if (showMoreBtn) showMoreBtn.click();

            await pause(1800);

            const currentCount = document.querySelectorAll('a[href*="/in/"]').length;
            if (currentCount === lastCount) {
              stagnantRounds++;
            } else {
              stagnantRounds = 0;
              lastCount = currentCount;
            }
          }
        }

        const anchors = Array.from(document.querySelectorAll('a[href*="/in/"]'));
        const urls = anchors
          .map((a) => {
            try {
              const urlObj = new URL(a.href);
              const match = urlObj.pathname.match(/^\/in\/([^/]+)/);
              return match ? `https://www.linkedin.com/in/${match[1]}/` : null;
            } catch {
              return null;
            }
          })
          .filter(Boolean);

        return Array.from(new Set(urls));
      },
    });

    profileUrls = result || [];
  } catch (err) {
    await syncState(false, `Failed to read connections page: ${err.message}`);
    return;
  }

  if (!isRunning) {
    await syncState(false, 'Stopped before opening profiles.');
    return;
  }

  if (profileUrls.length === 0) {
    await syncState(false, 'No connection profile links found. Scroll down manually and try again.');
    return;
  }

  await runSequentialScrape(profileUrls, fileHandle);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Each call is a short, separate injection, so a page navigation caused by
// clicking "Contact info" cannot kill a long-running in-page wait.
async function runPageMethod(tabId, method) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [method],
    func: (name) =>
      globalThis.liContactInfo ? { value: globalThis.liContactInfo[name]() } : { missing: true },
  });
  return injection ? injection.result : undefined;
}

async function callInTab(tabId, method) {
  try {
    let result = await runPageMethod(tabId, method);
    if (result?.missing) {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['contact-info.js'] });
      result = await runPageMethod(tabId, method);
    }
    return result?.value;
  } catch (err) {
    return undefined;
  }
}

async function pollTab(tabId, method, accept, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('Profile tab was closed');
    if ((tab.url || '').includes('linkedin.com')) {
      const value = await callInTab(tabId, method);
      if (accept(value)) return value;
    }
    await sleep(150);
  }
  return null;
}

function modalHasSettled() {
  let previousText = null;
  let sameReads = 0;
  return (value) => {
    if (!value) {
      previousText = null;
      sameReads = 0;
      return false;
    }
    sameReads = value.modalText === previousText ? sameReads + 1 : 0;
    previousText = value.modalText;
    return sameReads >= 2;
  };
}

async function processSingleProfile(profileUrl, fileHandle) {
  let tabId = null;

  try {
    const tab = await chrome.tabs.create({ url: profileUrl, active: true });
    tabId = tab.id;

    let clicked = false;
    let contact = null;
    let stats = { connections: null, followers: null };
    for (let attempt = 0; attempt < 3 && !contact; attempt++) {
      const alreadyOpen = attempt > 0 && (await callInTab(tabId, 'modalOpen'));
      if (!alreadyOpen) {
        const click = await pollTab(
          tabId,
          'clickContactInfo',
          (v) => Boolean(v?.clicked || v?.blocked),
          60000
        );
        if (!click) break;
        if (click.blocked) {
          await appendJsonToFile(fileHandle, {
            status: 'STOPPED_EARLY',
            reason: 'LinkedIn security checkpoint detected',
            timestamp: new Date().toISOString(),
          });
          return { checkpoint: true };
        }
        clicked = true;
        if (click.stats) stats = click.stats;
      }
      // A click made before LinkedIn finished wiring the link does nothing;
      // if no modal shows up shortly, click again.
      const opened = await pollTab(tabId, 'modalOpen', (v) => v === true, 4000);
      if (!opened) continue;
      contact = await pollTab(tabId, 'readModal', modalHasSettled(), 15000);
    }

    if (!contact) {
      await appendJsonToFile(fileHandle, {
        profileUrl,
        error: clicked
          ? 'Clicked Contact info but the modal did not open'
          : 'Contact info link was not found on the profile',
        scrapedAt: new Date().toISOString(),
      });
      return { saved: true };
    }

    const finalPage = await callInTab(tabId, 'pageState');
    const name = (finalPage?.title || '')
      .replace(/^\(\d+\)\s*/, '')
      .split('|')[0]
      .trim();

    // The followers count can render after the top card, so read again now.
    const laterStats = await callInTab(tabId, 'profileStats');

    await appendJsonToFile(fileHandle, {
      name: name || null,
      profileUrl,
      connections: stats.connections || laterStats?.connections || null,
      followers: stats.followers || laterStats?.followers || null,
      emails: contact.emails,
      phones: contact.phones,
      mobiles: contact.mobiles,
      scrapedAt: new Date().toISOString(),
    });
    return { saved: true };
  } catch (err) {
    await appendJsonToFile(fileHandle, {
      profileUrl,
      error: err.message,
      scrapedAt: new Date().toISOString(),
    }).catch(() => {});
    return { saved: true };
  } finally {
    // 7. Close the profile page so the loop can open the next one
    if (tabId !== null) {
      await chrome.tabs.remove(tabId).catch(() => {});
    }
  }
}

async function runSequentialScrape(urls, fileHandle) {
  let savedCount = 0;
  let checkpointHit = false;

  for (let i = 0; i < urls.length; i++) {
    if (!isRunning) break;

    const url = urls[i];
    await syncState(
      true,
      `Profile ${i + 1} of ${urls.length}: waiting for the Contact info link...\nSaved to file: ${savedCount}`
    );

    const outcome = await processSingleProfile(url, fileHandle);

    if (outcome.checkpoint) {
      checkpointHit = true;
      break;
    }

    if (outcome.saved) {
      savedCount++;
    }
  }

  let finalMessage = `Done. Saved ${savedCount} JSON records to ${fileHandle.name}.`;
  if (checkpointHit) {
    finalMessage = `Stopped early due to LinkedIn checkpoint. Saved ${savedCount} records.`;
  } else if (!isRunning && savedCount < urls.length) {
    finalMessage = `Stopped by user. Saved ${savedCount} records to ${fileHandle.name}.`;
  }

  await syncState(false, finalMessage);
}