const selectFileBtn = document.getElementById('selectFileBtn');
const fileInfoEl = document.getElementById('fileInfo');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const autoScrollCheckbox = document.getElementById('autoScroll');
const statusEl = document.getElementById('status');

let selectedFileHandle = null;

function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('LiScraperFileDB', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('handles');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveFileHandle(handle) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(handle, 'outputFile');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadFileHandle() {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readonly');
    const req = tx.objectStore('handles').get('outputFile');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

function renderUIState({ isRunning, statusText }) {
  if (isRunning) {
    selectFileBtn.disabled = true;
    startBtn.style.display = 'none';
    stopBtn.style.display = 'block';
    autoScrollCheckbox.disabled = true;
  } else {
    selectFileBtn.disabled = false;
    startBtn.style.display = 'block';
    startBtn.disabled = !selectedFileHandle;
    stopBtn.style.display = 'none';
    autoScrollCheckbox.disabled = false;
  }
  if (statusText) {
    statusEl.textContent = statusText;
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  selectedFileHandle = await loadFileHandle().catch(() => null);
  if (selectedFileHandle) {
    fileInfoEl.textContent = `Selected file: ${selectedFileHandle.name}`;
  }

  chrome.runtime.sendMessage({ action: 'GET_STATUS' }, (response) => {
    if (chrome.runtime.lastError || !response) {
      renderUIState({
        isRunning: false,
        statusText: 'Select a .txt file, open your LinkedIn Connections page, and click Start.',
      });
      return;
    }
    renderUIState(response);
  });
});

selectFileBtn.addEventListener('click', async () => {
  try {
    const [handle] = await window.showOpenFilePicker({
      multiple: false,
      types: [
        {
          description: 'Text Files',
          accept: { 'text/plain': ['.txt'] },
        },
      ],
    });

    // Save the handle immediately without calling requestPermission() here
    selectedFileHandle = handle;
    await saveFileHandle(handle);
    fileInfoEl.textContent = `Selected file: ${handle.name}`;
    startBtn.disabled = false;
    statusEl.textContent = 'File selected. Click "2. Start Reading Connections" to grant write access and begin.';
  } catch (err) {
    if (err.name !== 'AbortError') {
      statusEl.textContent = `File selection error: ${err.message}`;
    }
  }
});

startBtn.addEventListener('click', async () => {
  if (!selectedFileHandle) {
    statusEl.textContent = 'Please select an existing .txt file first.';
    return;
  }

  try {
    // Request write permission as the very first call in this click gesture
    const currentPerm = await selectedFileHandle.queryPermission({ mode: 'readwrite' });
    if (currentPerm !== 'granted') {
      const requestedPerm = await selectedFileHandle.requestPermission({ mode: 'readwrite' });
      if (requestedPerm !== 'granted') {
        statusEl.textContent = 'Write permission denied. Click Start again and allow editing.';
        return;
      }
    }
  } catch (err) {
    statusEl.textContent = `Permission error: ${err.message}`;
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url.includes('linkedin.com/mynetwork/invite-connect/connections')) {
    statusEl.textContent = 'Go to linkedin.com/mynetwork/invite-connect/connections/ first.';
    return;
  }

  renderUIState({ isRunning: true, statusText: 'Starting connection scan...' });

  chrome.runtime.sendMessage({
    action: 'INITIATE_RUN',
    tabId: tab.id,
    shouldAutoScroll: autoScrollCheckbox.checked,
  });
});

stopBtn.addEventListener('click', () => {
  stopBtn.disabled = true;
  statusEl.textContent = 'Stopping after active profiles finish...';
  chrome.runtime.sendMessage({ action: 'STOP_SCRAPE' });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'STATE_UPDATE') {
    stopBtn.disabled = false;
    renderUIState({
      isRunning: msg.isRunning,
      statusText: msg.statusText,
    });
  }
});