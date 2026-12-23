/**
 * Global Text-to-Speech (Read Aloud) controller.
 *
 * - On Android (Tauri shell): uses native `android.speech.tts.TextToSpeech` via
 *   `tts_android.rs` JNI commands and live `solomd:tts-state` events — works
 *   offline with system voices (including German) where WebView speechSynthesis
 *   is missing or unreliable.
 * - On Desktop / Web fallback: uses `window.speechSynthesis` with the same
 *   sentence-chunked pause/resume/rate state machine so the button works in
 *   desktop browsers / dev preview too.
 */
import { computed, ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { EditorView } from '@codemirror/view';
import { isAndroid } from '../lib/platform';
import { getPlainSelection } from '../lib/plain-selection';
import {
  nextTtsRate,
  splitIntoSpeechChunks,
  stripMarkdownForSpeech,
} from '../lib/tts-clean';

export type TtsPlaybackStatus = 'idle' | 'playing' | 'paused' | 'error';
export type TtsActionResult = 'started' | 'paused' | 'resumed' | 'empty' | 'error';

export interface TtsStatePayload {
  seq?: number;
  status: TtsPlaybackStatus;
  index: number;
  total: number;
  rate: number;
  error?: string;
}

const RATE_STORAGE_KEY = 'solomd.tts.rate';

function loadSavedRate(): number {
  try {
    const raw = window.localStorage.getItem(RATE_STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 0.5 && n <= 2.5) return n;
  } catch {
    /* ignore storage failures */
  }
  return 1;
}

function saveRate(rate: number): void {
  try {
    window.localStorage.setItem(RATE_STORAGE_KEY, String(rate));
  } catch {
    /* ignore storage failures */
  }
}

const hasTauriShell = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
const useNativeAndroidTts = () => hasTauriShell() && isAndroid();
const hasWebSpeech = () =>
  typeof window !== 'undefined' &&
  'speechSynthesis' in window &&
  typeof SpeechSynthesisUtterance !== 'undefined';

// Singleton state shared between Toolbar, ReadingView, and TtsPlayerBar.
const status = ref<TtsPlaybackStatus>('idle');
const rate = ref<number>(typeof window !== 'undefined' ? loadSavedRate() : 1);
const currentIndex = ref<number>(0);
const totalChunks = ref<number>(0);
const error = ref<string>('');
const sourceTitle = ref<string>('');
const selectionOnly = ref<boolean>(false);

let listenerInstalled = false;
let androidStateHandler: ((e: Event) => void) | null = null;
let nativeRequestSeq = 0;
let lastNativeEmitSeq = 0;

// Web Speech fallback state
let webChunks: string[] = [];
let webIndex = 0;
let webSessionId = 0;
let webLang = '';

function applyNativePayload(payload: Partial<TtsStatePayload> | null | undefined) {
  if (!payload) return;
  if (typeof payload.seq === 'number' && Number.isFinite(payload.seq)) {
    if (payload.seq < lastNativeEmitSeq) return;
    lastNativeEmitSeq = payload.seq;
  }
  if (
    payload.status === 'idle' ||
    payload.status === 'playing' ||
    payload.status === 'paused' ||
    payload.status === 'error'
  ) {
    status.value = payload.status;
  }
  if (typeof payload.index === 'number' && Number.isFinite(payload.index)) {
    currentIndex.value = Math.max(0, payload.index);
  }
  if (typeof payload.total === 'number' && Number.isFinite(payload.total)) {
    totalChunks.value = Math.max(0, payload.total);
  }
  if (typeof payload.rate === 'number' && Number.isFinite(payload.rate)) {
    rate.value = Math.min(2.5, Math.max(0.5, payload.rate));
  }
  error.value = typeof payload.error === 'string' ? payload.error : '';
  if (status.value === 'idle') {
    selectionOnly.value = false;
  }
}

function ensureAndroidListener() {
  if (listenerInstalled || typeof window === 'undefined') return;
  if (!useNativeAndroidTts()) return;
  listenerInstalled = true;
  androidStateHandler = (e: Event) => {
    const detail = (e as CustomEvent<TtsStatePayload>).detail;
    applyNativePayload(detail);
  };
  window.addEventListener('solomd:tts-state', androidStateHandler);
  // Sync with any existing native playback state (e.g., after WebView reload).
  const seq = ++nativeRequestSeq;
  void invoke<TtsStatePayload>('tts_status')
    .then((res) => {
      if (seq === nativeRequestSeq) applyNativePayload(res);
    })
    .catch(() => {
      /* ignore */
    });
}

function webSpeakCurrent() {
  if (!hasWebSpeech()) return;
  if (status.value !== 'playing') return;
  if (webIndex < 0 || webIndex >= webChunks.length) {
    status.value = 'idle';
    currentIndex.value = 0;
    totalChunks.value = 0;
    webChunks = [];
    webIndex = 0;
    selectionOnly.value = false;
    return;
  }
  const session = ++webSessionId;
  const idx = webIndex;
  const utt = new SpeechSynthesisUtterance(webChunks[idx]);
  utt.rate = Math.min(2.5, Math.max(0.5, rate.value));
  if (webLang) utt.lang = webLang;
  utt.onend = () => {
    if (session !== webSessionId || status.value !== 'playing') return;
    webIndex += 1;
    currentIndex.value = webIndex;
    webSpeakCurrent();
  };
  utt.onerror = (ev) => {
    if (session !== webSessionId || status.value !== 'playing') return;
    if (ev.error === 'interrupted' || ev.error === 'canceled') return;
    status.value = 'error';
    error.value = ev.error || 'Speech synthesis error';
  };
  currentIndex.value = idx;
  totalChunks.value = webChunks.length;
  try {
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utt);
  } catch (err) {
    status.value = 'error';
    error.value = err instanceof Error ? err.message : String(err);
  }
}

/**
 * Grab the currently selected text respecting the active surface:
 *   1. If focus/selection is inside Preview / ReadingView, use DOM selection.
 *   2. Focused CodeMirror editor (`view.hasFocus`).
 *   3. Windows plain block editor selection.
 *   4. Any non-empty DOM selection as fallback (avoids stale unfocused CM).
 */
export function getActiveSelectionForSpeech(): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') return '';
  const domSelObj = window.getSelection();
  const domSelText = domSelObj?.toString().trim() ?? '';
  const domAnchorEl =
    domSelObj?.anchorNode instanceof Element
      ? domSelObj.anchorNode
      : domSelObj?.anchorNode?.parentElement ?? null;
  if (domSelText && domAnchorEl?.closest('.preview-host, [data-reading-view]')) {
    return domSelText;
  }
  // Focused CodeMirror editor.
  try {
    const editors = document.querySelectorAll('.cm-editor');
    for (const el of editors) {
      if (!(el instanceof HTMLElement)) continue;
      const view = EditorView.findFromDOM(el);
      if (!view || !view.hasFocus) continue;
      const sel = view.state.selection.main;
      if (!sel.empty) {
        const sliced = view.state.sliceDoc(sel.from, sel.to).trim();
        if (sliced) return sliced;
      }
    }
  } catch {
    /* ignore */
  }
  // Plain block editor (if mounted and has selection).
  try {
    const plain = getPlainSelection();
    if (plain && plain.selection.trim()) return plain.selection.trim();
  } catch {
    /* ignore */
  }
  // Any remaining DOM selection.
  if (domSelText) return domSelText;
  return '';
}

export function useTts() {
  ensureAndroidListener();

  const isAvailable = computed(() => useNativeAndroidTts() || hasWebSpeech());
  const isActive = computed(() => status.value !== 'idle');
  const isPlaying = computed(() => status.value === 'playing');
  const isPaused = computed(() => status.value === 'paused');

  const progress = computed(() => {
    if (totalChunks.value <= 0) return 0;
    const done = status.value === 'idle' ? 0 : currentIndex.value;
    return Math.min(1, Math.max(0, done / totalChunks.value));
  });

  async function speakText(
    rawMarkdown: string,
    opts: { title?: string; preferredSelection?: string; lang?: string } = {},
  ): Promise<TtsActionResult> {
    const sel = (opts.preferredSelection ?? getActiveSelectionForSpeech()).trim();
    const isSel = sel.length > 0;
    const candidate = isSel ? sel : rawMarkdown;
    const cleaned = stripMarkdownForSpeech(candidate);
    const chunks = splitIntoSpeechChunks(cleaned);
    if (chunks.length === 0) {
      return 'empty';
    }

    sourceTitle.value = (opts.title ?? '').trim();
    selectionOnly.value = isSel;
    error.value = '';
    currentIndex.value = 0;
    totalChunks.value = chunks.length;

    if (useNativeAndroidTts()) {
      const seq = ++nativeRequestSeq;
      status.value = 'playing';
      try {
        const res = await invoke<TtsStatePayload>('tts_speak', {
          chunks,
          rate: rate.value,
          lang: opts.lang ?? '',
        });
        if (seq === nativeRequestSeq) applyNativePayload(res);
        return res.status === 'error' ? 'error' : 'started';
      } catch (err) {
        if (seq === nativeRequestSeq) {
          status.value = 'error';
          error.value = err instanceof Error ? err.message : String(err);
        }
        return 'error';
      }
    }

    if (hasWebSpeech()) {
      webSessionId += 1;
      webChunks = chunks;
      webIndex = 0;
      webLang = opts.lang ?? '';
      status.value = 'playing';
      webSpeakCurrent();
      return (status.value as TtsPlaybackStatus) === 'error' ? 'error' : 'started';
    }

    return 'error';
  }

  async function pause(): Promise<void> {
    if (status.value !== 'playing') return;
    if (useNativeAndroidTts()) {
      const seq = ++nativeRequestSeq;
      try {
        const res = await invoke<TtsStatePayload>('tts_pause');
        if (seq === nativeRequestSeq) applyNativePayload(res);
      } catch (err) {
        if (seq === nativeRequestSeq) {
          error.value = err instanceof Error ? err.message : String(err);
        }
      }
      return;
    }
    if (hasWebSpeech()) {
      webSessionId += 1;
      status.value = 'paused';
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  async function resume(): Promise<void> {
    if (status.value !== 'paused') return;
    if (useNativeAndroidTts()) {
      const seq = ++nativeRequestSeq;
      try {
        const res = await invoke<TtsStatePayload>('tts_resume');
        if (seq === nativeRequestSeq) applyNativePayload(res);
      } catch (err) {
        if (seq === nativeRequestSeq) {
          status.value = 'error';
          error.value = err instanceof Error ? err.message : String(err);
        }
      }
      return;
    }
    if (hasWebSpeech() && webIndex < webChunks.length) {
      status.value = 'playing';
      webSpeakCurrent();
    }
  }

  async function stop(): Promise<void> {
    if (useNativeAndroidTts()) {
      const seq = ++nativeRequestSeq;
      status.value = 'idle';
      currentIndex.value = 0;
      totalChunks.value = 0;
      selectionOnly.value = false;
      error.value = '';
      try {
        const res = await invoke<TtsStatePayload>('tts_stop');
        if (seq === nativeRequestSeq) applyNativePayload(res);
      } catch {
        /* ignore */
      }
      return;
    }
    webSessionId += 1;
    webChunks = [];
    webIndex = 0;
    status.value = 'idle';
    currentIndex.value = 0;
    totalChunks.value = 0;
    selectionOnly.value = false;
    error.value = '';
    if (hasWebSpeech()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  async function setRate(nextRate: number): Promise<void> {
    const clamped = Math.min(2.5, Math.max(0.5, Math.round(nextRate * 100) / 100));
    rate.value = clamped;
    saveRate(clamped);
    if (useNativeAndroidTts()) {
      const seq = ++nativeRequestSeq;
      try {
        const res = await invoke<TtsStatePayload>('tts_set_rate', { rate: clamped });
        if (seq === nativeRequestSeq) applyNativePayload(res);
      } catch {
        /* ignore */
      }
      return;
    }
    if (hasWebSpeech() && status.value === 'playing') {
      webSpeakCurrent();
    }
  }

  async function cycleRate(): Promise<void> {
    await setRate(nextTtsRate(rate.value));
  }

  async function togglePlayPause(
    rawMarkdown?: string,
    opts: { title?: string; preferredSelection?: string; lang?: string } = {},
  ): Promise<TtsActionResult> {
    if (status.value === 'playing') {
      await pause();
      return 'paused';
    }
    if (status.value === 'paused') {
      await resume();
      return (status.value as TtsPlaybackStatus) === 'error' ? 'error' : 'resumed';
    }
    if (rawMarkdown !== undefined) {
      return speakText(rawMarkdown, opts);
    }
    return 'empty';
  }

  return {
    status,
    rate,
    currentIndex,
    totalChunks,
    error,
    sourceTitle,
    selectionOnly,
    progress,
    isAvailable,
    isActive,
    isPlaying,
    isPaused,
    speakText,
    pause,
    resume,
    stop,
    setRate,
    cycleRate,
    togglePlayPause,
  };
}
