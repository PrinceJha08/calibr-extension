'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────
// Models in fallback order — tried sequentially on rate-limit (429) errors.
// Fallback used only if the live model fetch fails
const GROQ_MODELS_FALLBACK = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
];
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const SECTION_NAMES = ['Communication', 'Technical Skills', 'Leadership', 'Org Fit', 'Job Knowledge'];
const SILENCE_MS = 4500; // auto-score after 4.5s silence

// ─── State ───────────────────────────────────────────────────────────────────
const S = {
  apiKey:          '',
  jd:              '',
  resume:          '',
  duration:        45,
  sections:        [],   // [{name, questions: [{question, modelAnswer, followUps, scoringCriteria}]}]
  candidateName:   '',
  roleTitle:       '',
  currentSection:  0,
  currentQuestion: 0,
  transcript:      '',   // finalized transcript for current question
  interimText:     '',
  scores:          {},   // key: `${sectionIdx}_${qIdx}` → {score, reasoning, followUp}
  marks:           {},   // key: `${sectionIdx}_${qIdx}` → 'good' | 'poor'
  timerSec:        0,
  timerHandle:     null,
  silenceHandle:   null,
  isListening:     false,
  recognition:     null,
  liveSession:     null,
  whisper:         null,
  liveSource:      'tab',
  groqModels:      null,   // populated at runtime from Groq /models endpoint
  detectedModel:   '',
  apiVersion:      'v1beta',
  phase:           'setup',
};

// ─── DOM refs ─────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

// ─── Storage ──────────────────────────────────────────────────────────────────
async function loadApiKey() {
  return new Promise(resolve => {
    chrome.storage.local.get(['calibr_api_key', 'calibr_model', 'calibr_api_ver'], r => {
      if (r.calibr_model)   S.detectedModel = r.calibr_model;
      if (r.calibr_api_ver) S.apiVersion    = r.calibr_api_ver;
      resolve(r.calibr_api_key || '');
    });
  });
}

async function saveApiKey(key) {
  return new Promise(resolve => {
    chrome.storage.local.set({ calibr_api_key: key }, resolve);
  });
}

// Fetch live model list from Groq so we never chase deprecated model names
async function fetchGroqModels() {
  if (!S.apiKey) return;
  try {
    const resp = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { 'Authorization': `Bearer ${S.apiKey}` },
    });
    if (!resp.ok) return;
    const data = await resp.json();

    const models = (data.data || [])
      .map(m => m.id)
      .filter(id => !id.includes('whisper') && !id.includes('tts') && !id.includes('guard'));

    // Prefer large versatile models, then smaller fast ones
    models.sort((a, b) => {
      const rank = id => {
        if (id.includes('70b') && id.includes('versatile')) return 10;
        if (id.includes('70b'))  return 8;
        if (id.includes('maverick') || id.includes('scout')) return 7;
        if (id.includes('8b') && id.includes('instant'))    return 6;
        if (id.includes('8b'))   return 5;
        if (id.includes('9b'))   return 4;
        return 3;
      };
      return rank(b) - rank(a);
    });

    if (models.length) S.groqModels = models;
  } catch (_) {}
}

// ─── Error / Loading helpers ──────────────────────────────────────────────────
function showError(msg) {
  const el = $('error-banner');
  el.textContent = msg;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 8000);
}

function showMicFixBanner() {
  const el = $('error-banner');
  el.innerHTML = `
    Microphone blocked by Chrome.
    <a id="fix-mic-link" style="color:#ffaaaa;text-decoration:underline;cursor:pointer;display:block;margin-top:6px">
      ▶ Click here to grant microphone access
    </a>
    <span style="color:#ff8080;font-size:11px">Then close that tab and click 🎤 again.</span>`;
  el.classList.remove('hidden');

  $('fix-mic-link').addEventListener('click', () => {
    // Open the extension's own page as a normal tab — Chrome's mic prompt works there
    chrome.tabs.create({ url: chrome.runtime.getURL('mic-grant.html') });
  });
}

function setLoading(loading) {
  $('generate-btn').disabled = loading;
  $('generate-label').classList.toggle('hidden', loading);
  $('generate-spinner').classList.toggle('hidden', !loading);
}

// ─── Phase switching ──────────────────────────────────────────────────────────
function setPhase(phase) {
  S.phase = phase;
  ['setup', 'questions', 'live', 'verdict'].forEach(p => {
    $(`view-${p}`).classList.toggle('hidden', p !== phase);
    $(`view-${p}`).classList.toggle('active', p === phase);
  });

  const badge = $('phase-badge');
  badge.className = `badge badge-${phase === 'questions' ? 'plan' : phase}`;
  const labels = { setup: 'Setup', questions: 'Plan', live: 'Live', verdict: 'Verdict' };
  badge.textContent = labels[phase];
}

// ─── Model detection ──────────────────────────────────────────────────────────
async function detectBestModel() {
  const key = $('api-key-input').value.trim() || S.apiKey;
  if (!key) { showModelStatus('Enter your API key first', 'error'); return; }

  $('detect-model-btn').disabled = true;
  $('detect-model-btn').textContent = 'Detecting…';

  try {
    // Try v1 first, fallback to v1beta
    let models = [];
    for (const ver of ['v1', 'v1beta']) {
      const r = await fetch(`https://generativelanguage.googleapis.com/${ver}/models?key=${key}`);
      if (!r.ok) continue;
      const data = await r.json();
      models = (data.models || []).filter(m =>
        (m.supportedGenerationMethods || []).includes('generateContent')
      );
      if (models.length) {
        // Save which API version worked
        S.apiVersion = ver;
        await new Promise(res => chrome.storage.local.set({ calibr_api_ver: ver }, res));
        break;
      }
    }

    if (!models.length) {
      showModelStatus('No generateContent models found. Check your API key.', 'error');
      return;
    }

    // Prefer flash models, then pro, then anything
    const ranked = models.sort((a, b) => {
      const score = m => {
        const n = m.name;
        if (n.includes('2.0-flash') && !n.includes('lite')) return 10;
        if (n.includes('2.0-flash-lite'))                    return 9;
        if (n.includes('1.5-flash'))                         return 8;
        if (n.includes('2.5'))                               return 7;
        if (n.includes('flash'))                             return 6;
        if (n.includes('pro'))                               return 4;
        return 1;
      };
      return score(b) - score(a);
    });

    const best = ranked[0].name.replace('models/', '');
    S.detectedModel = best;
    await new Promise(res => chrome.storage.local.set({ calibr_model: best }, res));

    const allNames = ranked.slice(0, 5).map(m => m.name.replace('models/', '')).join(', ');
    showModelStatus(`✓ Using: ${best}\nAll available: ${allNames}`, 'success');

  } catch (e) {
    showModelStatus(`Detection failed: ${e.message}`, 'error');
  } finally {
    $('detect-model-btn').disabled = false;
    $('detect-model-btn').textContent = 'Auto-detect available model';
  }
}

function showModelStatus(msg, type) {
  const el = $('model-status');
  el.textContent = msg;
  el.className = `status-msg ${type}`;
  el.classList.remove('hidden');
  el.style.whiteSpace = 'pre-wrap';
}

// ─── Groq API (free, no billing needed) ──────────────────────────────────────
async function callClaude(messages, systemPrompt) {
  if (!S.apiKey) throw new Error('No API key. Click ⚙ to add your Groq API key.');

  const models = S.groqModels || GROQ_MODELS_FALLBACK;
  let lastErr;
  for (const model of models) {
    const resp = await fetch(GROQ_URL, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${S.apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages,
        ],
      }),
    });

    if (resp.ok) {
      const data = await resp.json();
      return data.choices[0].message.content;
    }

    const err = await resp.json().catch(() => ({}));
    const msg = err?.error?.message || `Groq API error ${resp.status}`;

    // Rate limit, quota, or decommissioned/unknown model — try next
    if (resp.status === 429 || resp.status === 404 || resp.status === 400) {
      lastErr = new Error(`All models unavailable. Last error: ${msg}`);
      continue;
    }

    throw new Error(msg);
  }

  throw lastErr;
}

function parseJSON(raw) {
  // Strip markdown fences
  let s = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();

  // Extract outermost { ... }
  const start = s.indexOf('{');
  const end   = s.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object found in response');
  s = s.slice(start, end + 1);

  // Fix trailing commas before ] or }  (most common LLM mistake)
  s = s.replace(/,(\s*[}\]])/g, '$1');

  // If JSON is truncated mid-array, close open structures
  s = closeTruncatedJSON(s);

  return JSON.parse(s);
}

function closeTruncatedJSON(s) {
  // Count unclosed brackets/braces
  const stack = [];
  let inString = false;
  let escape   = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (escape)              { escape = false; continue; }
    if (c === '\\' && inString) { escape = true; continue; }
    if (c === '"')           { inString = !inString; continue; }
    if (inString)            continue;
    if (c === '{' || c === '[') stack.push(c);
    if (c === '}' || c === ']') stack.pop();
  }

  // Trim any trailing comma before we close
  s = s.replace(/,\s*$/, '');

  // Close whatever is still open
  for (let i = stack.length - 1; i >= 0; i--) {
    s += stack[i] === '{' ? '}' : ']';
  }
  return s;
}

// ─── Generate Question Bank ───────────────────────────────────────────────────
async function generateQuestions() {
  const jdRaw     = $('jd-input').value.trim();
  const resumeRaw = $('resume-input').value.trim();

  if (!jdRaw || !resumeRaw) {
    showError('Please paste both the Job Description and the candidate Resume.');
    return;
  }
  if (!S.apiKey) {
    showError('No API key. Click ⚙ to add your Groq API key (free at console.groq.com/keys).');
    return;
  }

  // Truncate to keep the combined prompt under free-tier TPM limits (~6K tokens)
  const jd     = jdRaw.slice(0, 3000);
  const resume = resumeRaw.slice(0, 3000);

  S.jd     = jd;
  S.resume = resume;
  setLoading(true);

  const qPerSection = S.duration <= 30 ? 2 : S.duration <= 45 ? 3 : S.duration <= 60 ? 4 : 5;

  const systemPrompt = `You are an expert technical interviewer and talent evaluator.
Generate a calibrated interview question bank based on the provided JD and resume.
Return ONLY valid JSON — no markdown, no extra text.`;

  const userMsg = `JD:
${jd}

RESUME:
${resume}

Interview duration: ${S.duration} minutes
Questions per section: ${qPerSection}

Return this exact JSON structure:
{
  "candidateName": "...",
  "roleTitle": "...",
  "sections": [
    {
      "name": "Communication",
      "questions": [
        {
          "question": "...",
          "modelAnswer": "A strong answer would include...",
          "followUps": ["...", "..."],
          "scoringCriteria": "Look for..."
        }
      ]
    },
    { "name": "Technical Skills", "questions": [...] },
    { "name": "Leadership",       "questions": [...] },
    { "name": "Org Fit",          "questions": [...] },
    { "name": "Job Knowledge",    "questions": [...] }
  ]
}

Make questions specific to the candidate's background and role. Model answers should guide the interviewer on what a great response covers.`;

  try {
    const raw = await callClaude([{ role: 'user', content: userMsg }], systemPrompt);
    const parsed = parseJSON(raw);

    S.sections      = parsed.sections || [];
    S.candidateName = parsed.candidateName || 'Candidate';
    S.roleTitle     = parsed.roleTitle     || 'Role';

    renderQuestionsView();
    setPhase('questions');
  } catch (e) {
    showError(`Generation failed: ${e.message}`);
  } finally {
    setLoading(false);
  }
}

// ─── Score an Answer ──────────────────────────────────────────────────────────
async function scoreAnswer() {
  // Flush any buffered Whisper audio before scoring
  if (S.whisper) await S.whisper.flush();

  const transcript = S.transcript.trim();
  if (!transcript) {
    showError('No transcript yet — start the mic/tab audio and let the candidate answer.');
    return;
  }

  $('score-btn').disabled = true;
  $('score-btn').textContent = '…';

  const section  = S.sections[S.currentSection];
  const q        = section.questions[S.currentQuestion];
  const key      = `${S.currentSection}_${S.currentQuestion}`;

  const systemPrompt = `You are an expert technical interviewer evaluating a candidate's answer. Return ONLY valid JSON.`;

  const userMsg = `Section: ${section.name}
Question: ${q.question}
Model Answer: ${q.modelAnswer}
Scoring Criteria: ${q.scoringCriteria || 'Assess depth, clarity, and relevance.'}

Candidate's Answer:
"${transcript}"

Return this JSON:
{
  "score": <0-10>,
  "reasoning": "<1-2 sentence assessment>",
  "followUp": "<follow-up probe question if score < 7, or null if >= 7>",
  "keyPoints": ["<point the candidate made well or missed>"]
}`;

  try {
    const raw    = await callClaude([{ role: 'user', content: userMsg }], systemPrompt);
    const result = parseJSON(raw);
    S.scores[key] = result;
    renderScoreCard(result);
  } catch (e) {
    showError(`Scoring failed: ${e.message}`);
  } finally {
    $('score-btn').disabled = false;
    $('score-btn').textContent = '⚡ Score';
  }
}

// ─── Generate Verdict ─────────────────────────────────────────────────────────
async function generateVerdict() {
  setPhase('verdict');

  const summaryLines = S.sections.map((sec, si) =>
    sec.questions.map((q, qi) => {
      const score = S.scores[`${si}_${qi}`];
      const mark  = S.marks[`${si}_${qi}`];
      return `[${sec.name}] Q: ${q.question}\nA transcript: ${S.transcript || '(no transcript)'}\nScore: ${score ? score.score + '/10 — ' + score.reasoning : 'Not scored'}${mark ? ' | Mark: ' + mark : ''}`;
    }).join('\n')
  ).join('\n\n');

  const systemPrompt = `You are an expert hiring assessor. Analyze the interview and return ONLY valid JSON.`;

  const userMsg = `Interview Summary for ${S.candidateName} applying for ${S.roleTitle}:

${summaryLines}

Return this JSON:
{
  "verdict": "Strong Hire" | "Hire" | "Maybe" | "No Hire",
  "confidence": <50-98>,
  "summary": "<2-3 sentences>",
  "strengths": ["...", "...", "..."],
  "concerns": ["...", "..."],
  "sectionScores": {
    "Communication": <0-10>,
    "Technical Skills": <0-10>,
    "Leadership": <0-10>,
    "Org Fit": <0-10>,
    "Job Knowledge": <0-10>
  }
}`;

  try {
    const raw    = await callClaude([{ role: 'user', content: userMsg }], systemPrompt);
    const result = parseJSON(raw);
    renderVerdictView(result);
  } catch (e) {
    $('verdict-content').innerHTML = `<div style="color:var(--danger);padding:20px;font-size:13px;">Verdict failed: ${e.message}</div>`;
  }
}

// ─── Gemini Live API (WebSocket streaming) ────────────────────────────────────
class GeminiLive {
  constructor(apiKey) {
    this.apiKey      = apiKey;
    this.ws          = null;
    this.audioCtx    = null;
    this.processor   = null;
    this.stream      = null;
    this.ready       = false;
    this.partial     = '';
    this.onTranscript    = null;
    this.onSuggestion    = null;
    this.onStatusChange  = null;
  }

  async connect(systemPrompt) {
    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${this.apiKey}`;
    this.ws = new WebSocket(url);

    await new Promise((resolve, reject) => {
      this.ws.onopen  = resolve;
      this.ws.onerror = () => reject(new Error('WebSocket failed to open'));
    });

    this.ws.send(JSON.stringify({
      setup: {
        model: 'models/gemini-2.0-flash-live-001',
        generation_config: { response_modalities: ['TEXT'] },
        system_instruction: { parts: [{ text: systemPrompt }] },
      },
    }));

    // Wait for setupComplete before sending audio
    await new Promise(resolve => {
      const h = event => {
        const msg = JSON.parse(event.data);
        if (msg.setupComplete) { this.ws.removeEventListener('message', h); resolve(); }
      };
      this.ws.addEventListener('message', h);
    });

    this.ready = true;
    if (this.onStatusChange) this.onStatusChange('connected');

    this.ws.onmessage = event => {
      const msg = JSON.parse(event.data);

      if (msg.serverContent?.modelTurn?.parts) {
        const chunk = msg.serverContent.modelTurn.parts.map(p => p.text || '').join('');
        this.partial += chunk;
        if (this.onTranscript) this.onTranscript(this.partial);
      }

      if (msg.serverContent?.turnComplete && this.partial.trim()) {
        if (this.onSuggestion) this.onSuggestion(this.partial.trim());
        this.partial = '';
      }
    };

    this.ws.onclose = () => {
      this.ready = false;
      if (this.onStatusChange) this.onStatusChange('closed');
    };

    this.ws.onerror = () => {
      if (this.onStatusChange) this.onStatusChange('error');
    };
  }

  async startAudio(useTabCapture) {
    let stream;

    if (useTabCapture) {
      stream = await new Promise((resolve, reject) => {
        chrome.tabCapture.capture({ audio: true, video: false }, s => {
          if (chrome.runtime.lastError || !s) reject(new Error(chrome.runtime.lastError?.message || 'Tab capture failed'));
          else resolve(s);
        });
      });
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    }

    this.stream = stream;
    this.audioCtx = new AudioContext({ sampleRate: 16000 });
    const source = this.audioCtx.createMediaStreamSource(stream);
    this.processor = this.audioCtx.createScriptProcessor(2048, 1, 1);

    this.processor.onaudioprocess = e => {
      if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const f32  = e.inputBuffer.getChannelData(0);
      const i16  = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        i16[i] = Math.max(-32768, Math.min(32767, f32[i] * 32768));
      }
      const b64 = btoa(String.fromCharCode(...new Uint8Array(i16.buffer)));
      this.ws.send(JSON.stringify({
        realtime_input: {
          media_chunks: [{ mime_type: 'audio/pcm;rate=16000', data: b64 }],
        },
      }));
    };

    source.connect(this.processor);
    this.processor.connect(this.audioCtx.destination);
  }

  // Send a text message mid-session (e.g. when question changes)
  sendContext(text) {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      client_content: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turn_complete: true,
      },
    }));
  }

  stop() {
    this.ready = false;
    if (this.processor) { this.processor.disconnect(); this.processor = null; }
    if (this.audioCtx)  { this.audioCtx.close();       this.audioCtx  = null; }
    if (this.stream)    { this.stream.getTracks().forEach(t => t.stop()); this.stream = null; }
    if (this.ws)        { this.ws.close();               this.ws        = null; }
  }
}

function buildLiveSystemPrompt() {
  const sec = S.sections[S.currentSection];
  const q   = sec?.questions[S.currentQuestion];
  const prevScores = Object.entries(S.scores).map(([k, v]) => {
    const [si, qi] = k.split('_').map(Number);
    return `${S.sections[si]?.name} Q${qi + 1}: ${v.score}/10`;
  }).join(', ') || 'none yet';

  return `You are an AI copilot assisting an interviewer in a live job interview.

ROLE: ${S.roleTitle}
CANDIDATE: ${S.candidateName}
CURRENT SECTION: ${sec?.name || 'Unknown'}
CURRENT QUESTION: "${q?.question || ''}"
MODEL ANSWER GUIDANCE: ${q?.modelAnswer || ''}
SCORES SO FAR: ${prevScores}

INSTRUCTIONS:
As you hear the candidate speaking, provide:
1. A running LIVE TRANSCRIPT of what they say (keep updating as they speak)
2. After they pause or finish a thought, output a RECOMMENDATION in this exact format:

PROBE: [a follow-up question to dig deeper]
OR
ADVANCE: [reason the answer was sufficient — ready to move on]
OR
REDIRECT: [the candidate went off-track — suggest how to steer them back]

Keep recommendations under 20 words. Be direct and fast — the interviewer is listening live.
Do NOT provide a recommendation mid-sentence. Wait for a natural pause.`;
}

// Parse Gemini's suggestion output into structured display
function parseSuggestion(text) {
  const probeMatch    = text.match(/PROBE:\s*(.+)/i);
  const advanceMatch  = text.match(/ADVANCE:\s*(.+)/i);
  const redirectMatch = text.match(/REDIRECT:\s*(.+)/i);

  if (probeMatch)    return { type: 'PROBE',    text: probeMatch[1].trim() };
  if (advanceMatch)  return { type: 'ADVANCE',  text: advanceMatch[1].trim() };
  if (redirectMatch) return { type: 'REDIRECT', text: redirectMatch[1].trim() };
  return null;
}

// ─── Tab Audio Recorder ───────────────────────────────────────────────────────
// Captures the active tab's audio directly from the side panel via tabCapture.
// Best for remote interviews (Google Meet, Zoom, Teams) — gets the candidate's voice.
class TabAudioRecorder {
  constructor(apiKey) {
    this.apiKey   = apiKey;
    this.recorder = null;
    this.stream   = null;
    this.active   = false;
  }

  async start() {
    await chrome.runtime.sendMessage({ type: 'BG_SET_API_KEY', apiKey: this.apiKey });

    // Background holds the invoked-tab context; get a one-time stream ID from it
    const resp = await chrome.runtime.sendMessage({ type: 'BG_GET_STREAM_ID' });
    if (resp.error) throw new Error(resp.error);

    // getUserMedia with chromeMediaSourceId works from any extension context
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: resp.streamId,
        },
      },
      video: false,
    });

    await chrome.runtime.sendMessage({ type: 'PANEL_AUDIO_STARTED' });

    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus' : 'audio/webm';

    this.recorder = new MediaRecorder(this.stream, { mimeType: mime });

    this.recorder.ondataavailable = async (e) => {
      if (e.data.size === 0) return;
      const ab = await e.data.arrayBuffer();
      const u8 = new Uint8Array(ab);
      let b64 = '';
      for (let i = 0; i < u8.length; i += 8192) {
        b64 += String.fromCharCode(...u8.subarray(i, i + 8192));
      }
      chrome.runtime.sendMessage({ type: 'PANEL_AUDIO_CHUNK', data: btoa(b64), mimeType: mime });
    };

    this.recorder.start(1000);
    this.active = true;
  }

  async flush() {
    if (!this.active) return '';
    const resp = await chrome.runtime.sendMessage({ type: 'BG_FLUSH' });
    const text = resp?.text?.trim() || '';
    if (text) { S.transcript += ' ' + text; appendTranscript(text); }
    return text;
  }

  async stop() {
    this.active = false;
    if (this.recorder?.state !== 'inactive') this.recorder?.stop();
    this.stream?.getTracks().forEach(t => t.stop());
    const resp = await chrome.runtime.sendMessage({ type: 'BG_STOP_RECORDING' });
    const text = resp?.text?.trim() || '';
    if (text) { S.transcript += ' ' + text; appendTranscript(text); }
  }
}

// ─── Content Script Recorder ──────────────────────────────────────────────────
// Injects content_audio.js into the active tab so getUserMedia shows a normal
// address-bar permission prompt — the most reliable approach in MV3.
class OffscreenRecorder {
  constructor(apiKey) {
    this.apiKey  = apiKey;
    this.active  = false;
    this.tabId   = null;
  }

  async start() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active tab. Open a web page first.');
    if (!tab.url?.startsWith('http')) {
      throw new Error('Open a regular website (http/https) first, then click 🎤');
    }
    this.tabId = tab.id;

    // Store API key in background before injecting
    await chrome.runtime.sendMessage({ type: 'BG_SET_API_KEY', apiKey: this.apiKey });

    // Inject recorder into the page — getUserMedia prompt appears in that tab
    await chrome.scripting.executeScript({
      target: { tabId: this.tabId },
      files:  ['content_audio.js'],
    });

    this.active = true;
    // content_audio.js connects via port and sends RECORDING_STARTED when mic is live
  }

  async flush() {
    if (!this.active) return '';
    const resp = await chrome.runtime.sendMessage({ type: 'BG_FLUSH' });
    const text = resp?.text?.trim() || '';
    if (text) { S.transcript += ' ' + text; appendTranscript(text); }
    return text;
  }

  async stop() {
    this.active = false;
    const resp = await chrome.runtime.sendMessage({ type: 'BG_STOP_RECORDING' });
    const text = resp?.text?.trim() || '';
    if (text) { S.transcript += ' ' + text; appendTranscript(text); }
  }
}

// ─── Listen for auto-flush transcript chunks from offscreen ──────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'MIC_STARTED') {
    // Content script confirmed mic is live
    S.isListening = true;
    setMicUI(true, '⏹', '⏺ REC', true);
  }
  if (msg.type === 'TRANSCRIPT_CHUNK' && msg.text) {
    S.transcript += ' ' + msg.text.trim();
    appendTranscript(msg.text.trim());
    getQuickHint(msg.text.trim()); // non-blocking live eval
  }
  if (msg.type === 'TRANSCRIPT_ERROR') {
    showError(`Transcription failed: ${msg.error}`);
  }
  if (msg.type === 'RECORDING_FAILED') {
    stopListening();
    showError(`Mic blocked (${msg.errorName}): ${msg.error}`);
  }
  if (msg.type === 'MIC_ENDED' && S.isListening) {
    stopListening();
    showError('Audio stream ended. Click 🎤 to restart.');
  }
});

// ─── Speech Recognition (Mic mode — for in-person / headsets) ────────────────
function initRecognition() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) { showError('Speech recognition unavailable. Use Tab Audio mode instead.'); return; }

  const rec = new SpeechRec();
  rec.continuous = true; rec.interimResults = true; rec.lang = 'en-US';

  rec.onresult = event => {
    let finals = '', interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const t = event.results[i][0].transcript;
      if (event.results[i].isFinal) finals += t + ' '; else interim = t;
    }
    if (finals) { S.transcript += finals; appendTranscript(finals, false); }
    $('interim-text').textContent = interim;
    clearTimeout(S.silenceHandle);
    if (S.transcript.trim()) {
      S.silenceHandle = setTimeout(() => { if (S.isListening) scoreAnswer(); }, SILENCE_MS);
    }
  };

  rec.onend = () => { if (S.isListening) { try { rec.start(); } catch (_) {} } };
  rec.onerror = e => {
    if (e.error === 'not-allowed') {
      S.isListening = false;
      setMicUI(false, '🎤', '●', false);
      switchAudioMode('tab');
      showError('Mic blocked by Chrome. Switched to Tab Audio — click 🎤 to capture your meeting tab.');
    } else if (e.error !== 'no-speech') {
      showError(`Mic error: ${e.error}`);
    }
  };
  S.recognition = rec;
}

// ─── Audio Level Meter ────────────────────────────────────────────────────────
let _levelRAF = null;
let _levelCtx = null;

function startLevelMeter(stream) {
  const meter = $('level-meter');
  if (!meter) return;
  meter.classList.remove('hidden');
  const bars = [...meter.querySelectorAll('.level-bar')];
  bars.forEach(b => b.classList.remove('animated'));

  try {
    _levelCtx = new AudioContext();
    const analyser = _levelCtx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.75;
    _levelCtx.createMediaStreamSource(stream).connect(analyser);

    const data = new Uint8Array(analyser.frequencyBinCount);
    const step = Math.floor(data.length / bars.length);

    function tick() {
      analyser.getByteFrequencyData(data);
      bars.forEach((bar, i) => {
        const slice = data.slice(i * step, (i + 1) * step);
        const avg = slice.reduce((a, v) => a + v, 0) / slice.length;
        bar.style.height = `${Math.max(12, Math.min(100, (avg / 255) * 100))}%`;
      });
      _levelRAF = requestAnimationFrame(tick);
    }
    tick();
  } catch (_) {
    startLevelMeterAnimated();
  }
}

function startLevelMeterAnimated() {
  const meter = $('level-meter');
  if (!meter) return;
  meter.classList.remove('hidden');
  meter.querySelectorAll('.level-bar').forEach(b => b.classList.add('animated'));
}

function stopLevelMeter() {
  if (_levelRAF) { cancelAnimationFrame(_levelRAF); _levelRAF = null; }
  if (_levelCtx) { _levelCtx.close().catch(() => {}); _levelCtx = null; }
  const meter = $('level-meter');
  if (!meter) return;
  meter.classList.add('hidden');
  meter.querySelectorAll('.level-bar').forEach(b => {
    b.classList.remove('animated');
    b.style.height = '12%';
  });
}

function showLiveHint(text) {
  const el = $('live-hint');
  if (!el || !text) return;
  el.textContent = text;
  el.classList.remove('hidden');
}

async function getQuickHint(newText) {
  if (!S.apiKey || !S.sections.length) return;
  const section = S.sections[S.currentSection];
  const q = section?.questions[S.currentQuestion];
  if (!q) return;

  try {
    const resp = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${S.apiKey}` },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        max_tokens: 60,
        messages: [
          { role: 'system', content: 'You are a live interview assistant. Reply in ONE short sentence.' },
          { role: 'user', content: `Q: "${q.question}"\nCandidate said: "${newText.slice(0, 300)}"\nCriteria: ${(q.scoringCriteria || q.modelAnswer || '').slice(0, 150)}\n\nOn track or what's missing?` },
        ],
      }),
    });
    if (!resp.ok) return;
    const data = await resp.json();
    const hint = data?.choices?.[0]?.message?.content?.trim();
    if (hint) showLiveHint(hint);
  } catch (_) {}
}

function appendTranscript(text, scroll = true) {
  const el = $('transcript-text');
  el.textContent = S.transcript.trim();
  if (scroll) {
    const wrap = $('transcript-scroll');
    wrap.scrollTop = wrap.scrollHeight;
  }
}

// ─── Unified mic toggle ───────────────────────────────────────────────────────
async function startListening() {
  setMicUI(true, '⏹', '⏺ starting…', true);
  try {
    if (S.liveSource === 'tab') {
      S.whisper = new TabAudioRecorder(S.apiKey);
      await S.whisper.start();
      startLevelMeter(S.whisper.stream); // real amplitude from captured stream
      // MIC_STARTED is broadcast by background after PANEL_AUDIO_STARTED
    } else {
      S.whisper = new OffscreenRecorder(S.apiKey);
      await S.whisper.start();
      startLevelMeterAnimated(); // CSS fallback — stream is inside content script
      // UI flips to '⏺ REC' via MIC_STARTED message from content script
    }
  } catch (e) {
    setMicUI(false, '🎤', '●', false);
    S.whisper = null;
    showError(e.message);
  }
}

async function stopListening() {
  S.isListening = false;
  clearTimeout(S.silenceHandle);
  stopLevelMeter();

  if (S.whisper) {
    setMicUI(false, '🎤', '⏳ saving…', false);
    await S.whisper.stop();
    S.whisper = null;
  }
  setMicUI(false, '🎤', '●', false);
}

function setMicUI(active, icon, statusText, pulse) {
  $('mic-btn').textContent = icon;
  $('mic-btn').classList.toggle('listening', active);
  $('mic-status').textContent = statusText;
  $('mic-status').classList.toggle('active', pulse);
}

async function toggleMic() {
  S.isListening ? await stopListening() : await startListening();
}

function switchAudioMode(mode) {
  S.liveSource = mode;
  document.querySelectorAll('.mode-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.src === mode);
  });
  document.querySelectorAll('.source-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.src === mode);
  });
}

// ─── Timer ────────────────────────────────────────────────────────────────────
function startTimer() {
  S.timerSec = 0;
  $('timer-display').classList.remove('hidden');
  S.timerHandle = setInterval(() => {
    S.timerSec++;
    $('timer-display').textContent = formatTime(S.timerSec);
  }, 1000);
}

function stopTimer() {
  clearInterval(S.timerHandle);
}

function formatTime(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

// ─── Render: Questions View ───────────────────────────────────────────────────
function renderQuestionsView() {
  $('candidate-meta').innerHTML =
    `<strong>${S.candidateName}</strong> — ${S.roleTitle} &nbsp;·&nbsp; ${S.duration} min`;

  const list = $('questions-list');
  list.innerHTML = '';

  S.sections.forEach((sec, si) => {
    const block = document.createElement('div');
    block.className = 'section-block';

    const header = document.createElement('div');
    header.className = 'section-header';
    header.innerHTML = `
      <span class="section-title">${sec.name}</span>
      <span class="section-count">${sec.questions.length} questions</span>`;

    const qs = document.createElement('div');
    qs.className = 'section-questions';

    sec.questions.forEach((q, qi) => {
      const item = document.createElement('div');
      item.className = 'q-item';
      item.innerHTML = `<div class="q-item-text">${qi + 1}. ${q.question}</div>`;
      qs.appendChild(item);
    });

    header.addEventListener('click', () => qs.classList.toggle('hidden'));
    block.appendChild(header);
    block.appendChild(qs);
    list.appendChild(block);
  });
}

// ─── Render: Live View ────────────────────────────────────────────────────────
function renderLiveQuestion() {
  const section = S.sections[S.currentSection];
  const q       = section.questions[S.currentQuestion];

  // Section pills
  const pillsRow = $('section-pills');
  pillsRow.innerHTML = '';
  S.sections.forEach((sec, si) => {
    const pill = document.createElement('span');
    pill.className = 'sec-pill' +
      (si === S.currentSection ? ' active' : '') +
      (si < S.currentSection ? ' done' : '');
    pill.textContent = sec.name.split(' ')[0]; // short label
    pillsRow.appendChild(pill);
  });

  const totalQ = S.sections.reduce((a, s) => a + s.questions.length, 0);
  const doneQ  = S.sections.slice(0, S.currentSection).reduce((a, s) => a + s.questions.length, 0)
               + S.currentQuestion + 1;
  $('question-counter').textContent = `Q ${doneQ}/${totalQ}`;

  // Question text
  $('current-question').textContent = q.question;
  $('model-answer-body').textContent = q.modelAnswer;
  $('model-answer-body').classList.add('hidden');
  $('model-answer-toggle').textContent = '▸ Model Answer';

  // Reset transcript + score for new question
  S.transcript  = '';
  S.interimText = '';
  $('transcript-text').textContent = '';
  $('interim-text').textContent    = '';
  $('live-hint').classList.add('hidden');
  $('score-card').classList.add('hidden');
  $('mark-good-btn').classList.remove('active');
  $('mark-poor-btn').classList.remove('active');
}

// ─── Render: Score Card ───────────────────────────────────────────────────────
function renderScoreCard(result) {
  const score = result.score;
  const color = score >= 8 ? 'var(--success)' : score >= 5 ? 'var(--warning)' : 'var(--danger)';

  $('score-value').textContent = `${score}/10`;
  $('score-value').style.color = color;
  $('score-bar').style.width   = `${score * 10}%`;
  $('score-bar').style.background = color;
  $('score-reasoning').textContent = result.reasoning || '';

  const followup = $('score-followup');
  if (result.followUp) {
    followup.textContent = result.followUp;
    followup.classList.remove('hidden');
  } else {
    followup.classList.add('hidden');
  }

  $('score-card').classList.remove('hidden');
}

// ─── Render: Verdict View ─────────────────────────────────────────────────────
function renderVerdictView(result) {
  const verdictClass = {
    'Strong Hire': 'strong-hire',
    'Hire':        'hire',
    'Maybe':       'maybe',
    'No Hire':     'no-hire',
  }[result.verdict] || 'maybe';

  const verdictColor = {
    'Strong Hire': 'var(--success)',
    'Hire':        'var(--success)',
    'Maybe':       'var(--warning)',
    'No Hire':     'var(--danger)',
  }[result.verdict] || 'var(--warning)';

  const sectionScoresHTML = SECTION_NAMES.map(name => {
    const score = result.sectionScores?.[name] ?? 0;
    const color = score >= 8 ? 'var(--success)' : score >= 5 ? 'var(--warning)' : 'var(--danger)';
    return `
      <div class="section-score-row">
        <span class="section-score-name">${name}</span>
        <div class="section-score-bar-wrap">
          <div class="section-score-bar" style="width:${score*10}%;background:${color}"></div>
        </div>
        <span class="section-score-num" style="color:${color}">${score}</span>
      </div>`;
  }).join('');

  const strengthsHTML = (result.strengths || [])
    .map(s => `<li>${s}</li>`).join('');
  const concernsHTML  = (result.concerns  || [])
    .map(c => `<li>${c}</li>`).join('');

  $('verdict-content').innerHTML = `
    <div class="verdict-signal ${verdictClass}">
      <div class="verdict-label" style="color:${verdictColor}">${result.verdict}</div>
      <div class="verdict-confidence">${result.confidence}% confidence &nbsp;·&nbsp; ${formatTime(S.timerSec)} interview</div>
    </div>

    <div class="verdict-card">
      <div class="verdict-section-title">Summary</div>
      <div class="verdict-summary">${result.summary}</div>
    </div>

    <div class="verdict-card">
      <div class="verdict-section-title">Section Scores</div>
      ${sectionScoresHTML}
    </div>

    ${strengthsHTML ? `
    <div class="verdict-card">
      <div class="verdict-section-title">Strengths</div>
      <ul class="verdict-list pros">${strengthsHTML}</ul>
    </div>` : ''}

    ${concernsHTML ? `
    <div class="verdict-card">
      <div class="verdict-section-title">Concerns</div>
      <ul class="verdict-list cons">${concernsHTML}</ul>
    </div>` : ''}
  `;
}

// ─── Navigation helpers ───────────────────────────────────────────────────────
function advanceQuestion() {
  stopListening();

  const section = S.sections[S.currentSection];
  if (S.currentQuestion < section.questions.length - 1) {
    S.currentQuestion++;
  } else if (S.currentSection < S.sections.length - 1) {
    S.currentSection++;
    S.currentQuestion = 0;
  } else {
    stopTimer();
    stopLiveAI();
    generateVerdict();
    return;
  }
  renderLiveQuestion();
  notifyLiveSessionNewQuestion();
}

// ─── Gemini Live controls ─────────────────────────────────────────────────────
async function startLiveAI() {
  if (!S.apiKey) { showError('No API key set.'); return; }

  const panel = $('ai-panel');
  panel.classList.remove('hidden');
  setAIConnStatus('connecting');

  try {
    const session = new GeminiLive(S.apiKey);

    session.onTranscript = text => {
      $('ai-live-transcript').textContent = text;
    };

    session.onSuggestion = fullText => {
      // Mirror transcript as final answer to Web Speech transcript area too
      S.transcript = fullText;
      $('transcript-text').textContent = fullText;
      $('interim-text').textContent = '';

      const parsed = parseSuggestion(fullText);
      renderAISuggestion(parsed);
    };

    session.onStatusChange = status => setAIConnStatus(status);

    await session.connect(buildLiveSystemPrompt());
    await session.startAudio(S.liveSource === 'tab');

    S.liveSession = session;
    $('live-ai-btn').classList.add('active');
    $('live-ai-btn').title = 'Stop Gemini Live';

  } catch (e) {
    showError(`Live AI failed: ${e.message}`);
    setAIConnStatus('error');
    $('ai-panel').classList.add('hidden');
  }
}

function stopLiveAI() {
  if (S.liveSession) {
    S.liveSession.stop();
    S.liveSession = null;
  }
  $('live-ai-btn').classList.remove('active');
  $('ai-panel').classList.add('hidden');
}

function setAIConnStatus(status) {
  const el = $('ai-conn-status');
  el.className = `ai-conn-status ${status}`;
  el.textContent = { connecting: 'connecting…', connected: '● live', error: 'error', closed: 'closed' }[status] || status;
  if (status === 'connected') $('ai-panel').classList.add('connected');
  else $('ai-panel').classList.remove('connected');
}

function renderAISuggestion(parsed) {
  const box = $('ai-suggestion-box');
  if (!parsed) { box.classList.add('hidden'); return; }

  const typeClass = { PROBE: 'type-probe', ADVANCE: 'type-advance', REDIRECT: 'type-redirect' }[parsed.type] || '';
  box.innerHTML = `
    <div class="suggestion-label">AI Recommends</div>
    <span class="suggestion-type ${typeClass}">${parsed.type}</span>${parsed.text}`;
  box.classList.remove('hidden');
}

// Update live session context when question changes
function notifyLiveSessionNewQuestion() {
  if (!S.liveSession) return;
  const sec = S.sections[S.currentSection];
  const q   = sec?.questions[S.currentQuestion];
  if (!q) return;
  S.liveSession.sendContext(
    `The interviewer has moved to the next question.\nSection: ${sec.name}\nNew question: "${q.question}"\nModel answer guidance: ${q.modelAnswer}`
  );
  $('ai-suggestion-box').classList.add('hidden');
  $('ai-live-transcript').textContent = '';
}

// ─── Event Bindings ───────────────────────────────────────────────────────────
function bindEvents() {
  // Settings
  $('settings-btn').addEventListener('click', () => {
    $('api-key-input').value = S.apiKey;
    $('settings-panel').classList.remove('hidden');
  });
  $('close-settings').addEventListener('click', () => {
    $('settings-panel').classList.add('hidden');
  });
  $('detect-model-btn').addEventListener('click', detectBestModel);

  $('save-key-btn').addEventListener('click', async () => {
    const key = $('api-key-input').value.trim();
    if (!key.startsWith('gsk_') || key.length < 20) {
      const st = $('key-status');
      st.textContent = 'Key should start with gsk_ — get one free at console.groq.com/keys';
      st.className = 'status-msg error';
      st.classList.remove('hidden');
      return;
    }
    S.apiKey = key;
    await saveApiKey(key);
    fetchGroqModels(); // refresh live model list with new key
    const st = $('key-status');
    st.textContent = 'Saved!';
    st.className = 'status-msg success';
    st.classList.remove('hidden');
    $('no-key-warning').classList.add('hidden');
    setTimeout(() => {
      $('settings-panel').classList.add('hidden');
      st.classList.add('hidden');
    }, 1200);
  });

  // Duration pills
  document.querySelectorAll('#duration-group .pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('#duration-group .pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      S.duration = parseInt(pill.dataset.value, 10);
    });
  });

  // Generate plan
  $('generate-btn').addEventListener('click', generateQuestions);

  // Back to setup
  $('back-to-setup').addEventListener('click', () => setPhase('setup'));

  // Start interview
  $('start-interview-btn').addEventListener('click', () => {
    S.currentSection  = 0;
    S.currentQuestion = 0;
    S.scores          = {};
    S.marks           = {};
    S.timerSec        = 0;
    setPhase('live');
    renderLiveQuestion();
    startTimer();
  });

  // Model answer toggle
  $('model-answer-toggle').addEventListener('click', () => {
    const body = $('model-answer-body');
    const isHidden = body.classList.toggle('hidden');
    $('model-answer-toggle').textContent = isHidden ? '▸ Model Answer' : '▾ Model Answer';
  });

  // Dismiss speaker tip
  $('dismiss-tip').addEventListener('click', () => $('speaker-tip').classList.add('hidden'));

  // Mic toggle
  $('mic-btn').addEventListener('click', toggleMic);

  // Score answer
  $('score-btn').addEventListener('click', scoreAnswer);

  // Next question
  $('next-btn').addEventListener('click', advanceQuestion);

  // Mark good / poor
  $('mark-good-btn').addEventListener('click', () => {
    const key = `${S.currentSection}_${S.currentQuestion}`;
    S.marks[key] = 'good';
    $('mark-good-btn').classList.add('active');
    $('mark-poor-btn').classList.remove('active');
  });
  $('mark-poor-btn').addEventListener('click', () => {
    const key = `${S.currentSection}_${S.currentQuestion}`;
    S.marks[key] = 'poor';
    $('mark-poor-btn').classList.add('active');
    $('mark-good-btn').classList.remove('active');
  });

  // Live AI toggle
  $('live-ai-btn').addEventListener('click', () => {
    S.liveSession ? stopLiveAI() : startLiveAI();
  });

  // Transcript header mode toggle (Tab / Mic) — controls Whisper capture source
  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', () => switchAudioMode(btn.dataset.src));
  });

  // AI panel source toggle — also switches S.liveSource and restarts Gemini Live if active
  document.querySelectorAll('.source-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      switchAudioMode(btn.dataset.src);
      if (S.liveSession) { stopLiveAI(); startLiveAI(); }
    });
  });

  // End interview
  $('end-interview-btn').addEventListener('click', async () => {
    await stopListening();
    stopLiveAI();
    stopTimer();
    generateVerdict();
  });

  // New interview
  $('new-interview-btn').addEventListener('click', () => {
    stopListening();
    stopLiveAI();
    stopTimer();
    S.sections = [];
    S.scores   = {};
    S.marks    = {};
    $('timer-display').classList.add('hidden');
    setPhase('setup');
  });
}

// ─── Init ─────────────────────────────────────────────────────────────────────
(async function init() {
  S.apiKey = await loadApiKey();

  if (!S.apiKey) {
    $('no-key-warning').classList.remove('hidden');
  } else {
    fetchGroqModels(); // non-blocking — populate live model list in background
  }

  bindEvents();
  switchAudioMode(S.liveSource); // sync toggle UI with default state ('tab')
  setPhase('setup');
})();
