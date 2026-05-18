'use strict';

let stream     = null;
let recorder   = null;
let chunks     = [];
let flushTimer = null;
let apiKey     = '';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;

  if (msg.type === 'START_RECORDING') {
    apiKey = msg.apiKey || '';
    startRecording(msg.streamId)
      .then(() => {
        console.log('[Calibr offscreen] Recording started OK. apiKey set:', !!apiKey);
        sendResponse({ ok: true });
      })
      .catch(e => {
        console.error('[Calibr offscreen] startRecording failed:', e.name, e.message);
        chrome.runtime.sendMessage({ type: 'RECORDING_FAILED', error: e.message, errorName: e.name });
        sendResponse({ ok: false, error: e.message, errorName: e.name });
      });
    return true;
  }

  if (msg.type === 'STOP_RECORDING') {
    stopRecording()
      .then(text => sendResponse({ ok: true, text }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === 'FLUSH') {
    flushToWhisper()
      .then(text => {
        console.log('[Calibr offscreen] Flush complete, chars:', text.length);
        sendResponse({ ok: true, text });
      })
      .catch(e => {
        console.error('[Calibr offscreen] Whisper failed:', e.message);
        sendResponse({ ok: false, error: e.message });
      });
    return true;
  }

  return false;
});

async function startRecording(streamId) {
  // Try tab audio first (captures meeting output — both voices)
  if (streamId) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          },
        },
        video: false,
      });
      console.log('[Calibr offscreen] Using tab audio stream');
    } catch (e) {
      console.warn('[Calibr offscreen] Tab stream failed, falling back to mic:', e.message);
      stream = null;
    }
  }

  // Fallback: direct mic capture
  if (!stream) {
    const attempts = [
      { audio: { echoCancellation: false, noiseSuppression: false } },
      { audio: true },
    ];
    let lastErr;
    for (const c of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(c);
        console.log('[Calibr offscreen] Using mic stream, constraints:', JSON.stringify(c));
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!stream) throw lastErr;
  }

  chunks = [];
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus' : 'audio/webm';
  recorder = new MediaRecorder(stream, { mimeType: mime });
  recorder.ondataavailable = e => {
    if (e.data.size > 0) {
      chunks.push(e.data);
      console.log('[Calibr offscreen] Audio chunk added, size:', e.data.size, 'total chunks:', chunks.length);
    }
  };
  recorder.start(1000);

  // Auto-flush every 15 s
  flushTimer = setInterval(async () => {
    console.log('[Calibr offscreen] Auto-flush triggered, chunks:', chunks.length);
    try {
      const text = await flushToWhisper();
      console.log('[Calibr offscreen] Whisper returned:', JSON.stringify(text));
      if (text.trim()) {
        chrome.runtime.sendMessage({ type: 'TRANSCRIPT_CHUNK', text });
      }
    } catch (e) {
      console.error('[Calibr offscreen] Auto-flush Whisper error:', e.message);
      chrome.runtime.sendMessage({ type: 'TRANSCRIPT_ERROR', error: e.message });
    }
  }, 15000);

  stream.getAudioTracks()[0].onended = () => {
    console.log('[Calibr offscreen] Audio track ended');
    chrome.runtime.sendMessage({ type: 'MIC_ENDED' });
  };
}

async function stopRecording() {
  clearInterval(flushTimer);
  if (recorder && recorder.state !== 'inactive') {
    await new Promise(r => { recorder.onstop = r; recorder.stop(); });
  }
  const text = await flushToWhisper().catch(() => '');
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  recorder = null;
  chunks   = [];
  return text;
}

async function flushToWhisper() {
  if (!chunks.length) {
    console.log('[Calibr offscreen] No chunks to flush');
    return '';
  }
  if (!apiKey) {
    throw new Error('No Groq API key set — open ⚙ Settings and save your key');
  }

  const blob = new Blob(chunks, { type: 'audio/webm' });
  chunks = [];
  console.log('[Calibr offscreen] Sending to Whisper, blob size:', blob.size);

  const form = new FormData();
  form.append('file', blob, 'audio.webm');
  form.append('model', 'whisper-large-v3-turbo');
  form.append('language', 'en');

  const resp = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}` },
    body: form,
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Whisper API error ${resp.status}`);
  }
  return (await resp.json()).text || '';
}
