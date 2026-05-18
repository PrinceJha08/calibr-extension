'use strict';

// Injected into the active tab when user clicks 🎤.
// Runs in the page's context so getUserMedia shows a normal address-bar prompt.

(async () => {
  // Don't inject twice
  if (window.__calibrAudioRunning) return;
  window.__calibrAudioRunning = true;

  const port = chrome.runtime.connect({ name: 'calibr_audio' });

  let recorder = null;
  let stream   = null;

  function cleanup() {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    if (stream) stream.getTracks().forEach(t => t.stop());
    window.__calibrAudioRunning = false;
  }

  port.onDisconnect.addListener(cleanup);

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false },
    });
  } catch (e) {
    port.postMessage({ type: 'RECORDING_ERROR', error: e.message, errorName: e.name });
    window.__calibrAudioRunning = false;
    return;
  }

  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus' : 'audio/webm';

  recorder = new MediaRecorder(stream, { mimeType: mime });

  recorder.ondataavailable = async (e) => {
    if (e.data.size === 0) return;
    const ab  = await e.data.arrayBuffer();
    const u8  = new Uint8Array(ab);
    let b64 = '';
    // chunk to avoid stack overflow on large buffers
    for (let i = 0; i < u8.length; i += 8192) {
      b64 += String.fromCharCode(...u8.subarray(i, i + 8192));
    }
    port.postMessage({ type: 'AUDIO_DATA', data: btoa(b64), mimeType: mime });
  };

  recorder.start(1000); // 1-second slices for low latency

  stream.getAudioTracks()[0].onended = () => {
    port.postMessage({ type: 'RECORDING_ENDED' });
    cleanup();
  };

  port.postMessage({ type: 'RECORDING_STARTED' });
})();
