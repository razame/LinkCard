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

const waitForTabComplete = (tabId) =>
  new Promise((resolve) => {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) return resolve();
      if (tab.status === 'complete') return resolve();

      const listener = (updatedTabId, info) => {
        if (updatedTabId === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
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

async function processSingleProfile(profileUrl, fileHandle) {
  let tabId = null;

  try {
    // 1. Open 1 profile tab and wait for browser load completion
    const tab = await chrome.tabs.create({ url: profileUrl, active: true });
    tabId = tab.id;
    await waitForTabComplete(tabId);

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [profileUrl],
      func: async (targetProfileUrl) => {
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));

        if (window.location.href.includes('/checkpoint')) {
          return { checkpoint: true };
        }

        // Locate "Contact info" link near profile header (image & name)
        const findTopCardContactLink = () => {
          const topSection =
            document.querySelector('h1')?.closest('section') ||
            document.querySelector('main section') ||
            document.body;

          return (
            topSection.querySelector('a#top-card-text-details-contact-info') ||
            topSection.querySelector('a[href*="/overlay/contact-info/"]') ||
            Array.from(topSection.querySelectorAll('a, button')).find(
              (el) => el.innerText && el.innerText.trim().toLowerCase() === 'contact info'
            )
          );
        };

        // 2. Wait for the profile page and top card "Contact info" link to load completely
        let contactLink = null;
        const pageReadyStart = Date.now();
        while (Date.now() - pageReadyStart < 15000) {
          const hasProfileHeader = Boolean(document.querySelector('h1')?.innerText?.trim());
          const candidateLink = findTopCardContactLink();
          if (hasProfileHeader && candidateLink) {
            contactLink = candidateLink;
            break;
          }
          await pause(300);
        }

        if (!contactLink) {
          return {
            error: 'Contact Info link not found after profile loaded',
            profileUrl: targetProfileUrl,
          };
        }

        // Small settle delay to ensure React click handlers are attached
        await pause(400);

        // 3. Click the "Contact info" link ONLY ONCE
        contactLink.scrollIntoView({ block: 'center', behavior: 'instant' });
        contactLink.click();

        // 4. Wait until the Contact Info modal opens and finishes loading its content
        const getLoadedModal = () => {
          const dialogs = Array.from(
            document.querySelectorAll(
              'div[role="dialog"], .artdeco-modal, #artdeco-modal-outlet div[role="dialog"]'
            )
          );

          for (const dialog of dialogs) {
            const rect = dialog.getBoundingClientRect();
            if (rect.width < 100 || rect.height < 80) continue;

            // Check that no loading spinner is active inside the modal
            const hasSpinner = Boolean(
              dialog.querySelector('.artdeco-spinner, [role="progressbar"]')
            );
            if (hasSpinner) continue;

            const text = (dialog.innerText || '').trim();
            const hasContactContent =
              text.includes('linkedin.com/in/') ||
              dialog.querySelector('a[href^="mailto:"]') ||
              dialog.querySelector('a[href^="tel:"]') ||
              dialog.querySelectorAll('section').length > 0;

            if (text.toLowerCase().includes('contact info') && hasContactContent) {
              return dialog;
            }
          }
          return null;
        };

        let modal = null;
        const modalWaitStart = Date.now();
        while (Date.now() - modalWaitStart < 15000) {
          modal = getLoadedModal();
          if (modal) break;
          await pause(250);
        }

        if (!modal) {
          return {
            error: 'Contact Info modal did not finish loading after single click',
            profileUrl: targetProfileUrl,
          };
        }

        // Wait until modal text stabilizes (ensures async fields are completely rendered)
        let prevText = modal.innerText || '';
        for (let check = 0; check < 4; check++) {
          await pause(300);
          const currentText = modal.innerText || '';
          if (currentText === prevText && currentText.length > 0) break;
          prevText = currentText;
        }

        // 5. Read the modal content
        const name =
          modal.querySelector('h1, #pv-contact-info')?.innerText?.trim() ||
          document.querySelector('h1')?.innerText?.trim() ||
          'Unknown';

        const modalText = modal.innerText || '';
        const lines = modalText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);

        const mailtoEmails = Array.from(modal.querySelectorAll('a[href^="mailto:"]')).map((a) =>
          a.href.replace(/^mailto:/i, '').trim()
        );
        const textEmails = modalText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
        const emails = Array.from(new Set([...mailtoEmails, ...textEmails]));

        const telPhones = Array.from(modal.querySelectorAll('a[href^="tel:"]')).map((a) =>
          a.href.replace(/^tel:/i, '').trim()
        );
        const labeledPhones = [];
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase() === 'phone' || lines[i].toLowerCase() === 'phones') {
            for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
              if (/^[\+\d\(\)\-\s\.]{7,25}$/.test(lines[j])) {
                labeledPhones.push(lines[j]);
              }
            }
          }
        }
        const phones = Array.from(new Set([...telPhones, ...labeledPhones]));

        const websites = Array.from(
          new Set(
            Array.from(modal.querySelectorAll('a[href^="http"]'))
              .map((a) => a.href.trim())
              .filter((href) => !href.includes('linkedin.com'))
          )
        );

        const getFieldAfterLabel = (label) => {
          const idx = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase());
          return idx !== -1 && lines[idx + 1] ? lines[idx + 1] : null;
        };

        const address = getFieldAfterLabel('Address');
        const birthday = getFieldAfterLabel('Birthday');
        const connectedOn = getFieldAfterLabel('Connected');

        const cleanLines = lines.filter(
          (l) => !['contact info', 'dismiss', name.toLowerCase()].includes(l.toLowerCase())
        );

        return {
          data: {
            name,
            profileUrl: targetProfileUrl,
            emails,
            phones,
            websites,
            address,
            birthday,
            connectedOn,
            rawModalLines: cleanLines,
            scrapedAt: new Date().toISOString(),
          },
        };
      },
    });

    if (result?.checkpoint) {
      await appendJsonToFile(fileHandle, {
        status: 'STOPPED_EARLY',
        reason: 'LinkedIn security checkpoint detected',
        timestamp: new Date().toISOString(),
      });
      return { checkpoint: true };
    }

    const recordToWrite = result?.error
      ? {
          profileUrl: result.profileUrl,
          error: result.error,
          scrapedAt: new Date().toISOString(),
        }
      : result.data;

    // 6. Copy data to the selected .txt file before closing the profile page
    await appendJsonToFile(fileHandle, recordToWrite);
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
      `Opening profile ${i + 1} of ${urls.length}...\nSaved to file: ${savedCount}`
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