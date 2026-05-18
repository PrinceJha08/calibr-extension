'use strict';

let invokedTabId = null;

chrome.action.onClicked.addListener((tab) => {
  invokedTabId = tab.id; // remember which tab the user invoked the extension on
  chrome.sidePanel.open({ tabId: tab.id });
});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// ── Audio capture state ───────────────────────────────────────────────────────
let audioPort    = null;
let audioChunks  = [];
let webmHeader   = null;  // first chunk contains WebM EBML header — must be prepended to every Whisper request
let flushTimer   = null;
let apiKey       = '';

// ── Port connection from injected content_audio.js ───────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'calibr_audio') return;

  audioPort = port;

  port.onMessage.addListener(async (msg) => {
    if (msg.type === 'RECORDING_STARTED') {
      audioChunks = [];
      webmHeader  = null;
      flushTimer  = setInterval(flushToWhisper, 5000);
      broadcast({ type: 'MIC_STARTED' });
    }

    if (msg.type === 'AUDIO_DATA') {
      if (!webmHeader) webmHeader = msg.data; // first chunk = WebM header
      audioChunks.push(msg.data);
    }

    if (msg.type === 'RECORDING_ERROR') {
      broadcast({ type: 'RECORDING_FAILED', error: msg.error, errorName: msg.errorName });
    }

    if (msg.type === 'RECORDING_ENDED') {
      clearInterval(flushTimer);
      await flushToWhisper();
      broadcast({ type: 'MIC_ENDED' });
    }
  });

  port.onDisconnect.addListener(() => {
    clearInterval(flushTimer);
    audioPort = null;
  });
});

// ── Whisper flush ─────────────────────────────────────────────────────────────
async function flushToWhisper() {
  if (!audioChunks.length) return '';
  if (!apiKey) {
    broadcast({ type: 'TRANSCRIPT_ERROR', error: 'No API key — open ⚙ and save your Groq key' });
    return '';
  }

  const chunks = audioChunks.splice(0); // take all pending chunks

  // WebM files need the EBML header in every standalone blob sent to Whisper.
  // The header is only in the first chunk the MediaRecorder ever produced.
  // Prepend it when it isn't already the first element of this batch.
  const toSend = (webmHeader && chunks[0] !== webmHeader)
    ? [webmHeader, ...chunks]
    : chunks;

  // Reconstruct binary from base64 slices
  const parts = toSend.map(b64 => {
    const bin  = atob(b64);
    const u8   = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  });
  const blob = new Blob(parts, { type: 'audio/webm' });

  try {
    const form = new FormData();
    form.append('file', blob, 'audio.webm');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('language', 'en');

    const resp = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${apiKey}` },
      body:    form,
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err?.error?.message || `Whisper ${resp.status}`);
    }

    const text = (await resp.json()).text || '';
    if (text.trim()) broadcast({ type: 'TRANSCRIPT_CHUNK', text });
    return text;
  } catch (e) {
    broadcast({ type: 'TRANSCRIPT_ERROR', error: e.message });
    return '';
  }
}

// ── Messages from side panel ──────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'BG_GET_STREAM_ID') {
    if (!invokedTabId) {
      sendResponse({ error: 'Click the Calibr icon while your interview tab is active, then try again.' });
      return false;
    }
    chrome.tabCapture.getMediaStreamId({ targetTabId: invokedTabId }, streamId => {
      if (chrome.runtime.lastError) {
        sendResponse({ error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ streamId });
      }
    });
    return true; // keep channel open for async callback
  }

  if (msg.type === 'BG_SET_API_KEY') {
    apiKey = msg.apiKey || '';
    sendResponse({ ok: true });
    return false;
  }

  // Audio sent directly from side panel (tab capture mode — no content script)
  if (msg.type === 'PANEL_AUDIO_STARTED') {
    audioChunks = [];
    webmHeader  = null;
    clearInterval(flushTimer);
    flushTimer  = setInterval(flushToWhisper, 5000);
    broadcast({ type: 'MIC_STARTED' });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'PANEL_AUDIO_CHUNK') {
    if (!webmHeader) webmHeader = msg.data;
    audioChunks.push(msg.data);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'BG_FLUSH') {
    flushToWhisper().then(text => sendResponse({ ok: true, text }));
    return true;
  }

  if (msg.type === 'BG_STOP_RECORDING') {
    if (audioPort) {
      try { audioPort.disconnect(); } catch (_) {}
      audioPort = null;
    }
    clearInterval(flushTimer);
    flushToWhisper().then(text => {
      webmHeader = null;
      sendResponse({ ok: true, text });
    });
    return true;
  }

  return false;
});

// ── Broadcast to all extension contexts (side panel picks it up) ──────────────
function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}
