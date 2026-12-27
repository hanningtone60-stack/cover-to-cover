/* Cover to Cover — Cross-Platform AI Tutor Voice Input Controller
 * Supports:
 *  1. Native Android SpeechRecognizer via Capacitor plugin `SafDiscovery` (runtime RECORD_AUDIO permission)
 *  2. Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) fallback on supported WebViews/browsers
 *  3. Clear unavailable/denied fallback messaging — never silently records and never breaks typed input
 * No paid APIs, no external network calls, and no extra dependencies.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtcVoiceInput = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function getNativePlugin() {
    try {
      const cap = typeof window !== 'undefined' && window.Capacitor;
      if (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) {
        return (cap.Plugins && cap.Plugins.SafDiscovery) || null;
      }
    } catch (_) {}
    return null;
  }

  function getWebSpeechCtor() {
    if (typeof window === 'undefined') return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function getCapability() {
    const native = getNativePlugin();
    if (native && typeof native.startVoiceInput === 'function') {
      return { available: true, backend: 'android-native' };
    }
    if (getWebSpeechCtor()) {
      return { available: true, backend: 'web-speech' };
    }
    return {
      available: false,
      backend: 'none',
      reason: 'Speech recognition is not supported on this device or browser. You can keep typing your question.'
    };
  }

  function createSessionController() {
    let listening = false;
    let cancelled = false;
    let stopping = false;
    let webRec = null;
    let nativeActive = false;
    let nativeStarted = false;
    let nativeHandles = [];
    let activeFinish = null;
    let activeCallbacks = null;

    function safe(fn) {
      if (typeof fn !== 'function') return undefined;
      try { return fn.apply(null, Array.prototype.slice.call(arguments, 1)); } catch (_) { return undefined; }
    }

    function cleanupNativeListeners() {
      const handles = nativeHandles;
      nativeHandles = [];
      handles.forEach((h) => {
        if (!h) return;
        if (typeof h.remove === 'function') {
          try { h.remove(); } catch (_) {}
          return;
        }
        if (typeof h.then === 'function') {
          h.then((res) => {
            try { if (res && typeof res.remove === 'function') res.remove(); } catch (_) {}
          }).catch(() => {});
        }
      });
    }

    function isListening() { return listening; }

    function stop() {
      if (!listening) return;
      stopping = true;
      if (nativeActive) {
        if (!nativeStarted) { cancel(); return; }
        const p = getNativePlugin();
        if (p && typeof p.stopVoiceInput === 'function') {
          try { p.stopVoiceInput(); } catch (_) {}
        }
        return;
      }
      if (webRec) {
        try { webRec.stop(); } catch (_) {}
      }
    }

    function cancel() {
      cancelled = true;
      stopping = false;
      const wasActive = listening || nativeActive || !!webRec;
      listening = false;
      nativeActive = false;
      nativeStarted = false;
      if (webRec) {
        const r = webRec;
        webRec = null;
        try { r.abort(); } catch (_) {}
      }
      const p = getNativePlugin();
      if (wasActive && p) {
        try {
          if (typeof p.cancelVoiceInput === 'function') p.cancelVoiceInput();
          else if (typeof p.stopVoiceInput === 'function') p.stopVoiceInput();
        } catch (_) {}
      }
      cleanupNativeListeners();
      const finish = activeFinish;
      activeFinish = null;
      if (finish) finish({ ok: false, code: 'CANCELLED', cancelled: true });
      if (activeCallbacks) safe(activeCallbacks.onState, 'idle');
    }

    function startNative(callbacks) {
      const onState = typeof callbacks.onState === 'function' ? callbacks.onState : () => {};
      const onTranscript = typeof callbacks.onTranscript === 'function' ? callbacks.onTranscript : () => {};
      const onPartial = typeof callbacks.onPartial === 'function' ? callbacks.onPartial : () => {};
      const onError = typeof callbacks.onError === 'function' ? callbacks.onError : () => {};
      const plugin = getNativePlugin();
      if (!plugin || typeof plugin.startVoiceInput !== 'function') {
        onState('idle');
        const msg = 'Voice input is not available in this build. You can keep typing your question.';
        onError(msg, 'UNAVAILABLE');
        return Promise.resolve({ ok: false, code: 'UNAVAILABLE', error: msg });
      }

      let settled = false;
      let resolveDone;
      const done = new Promise((resolve) => { resolveDone = resolve; });
      const CANCELLED_MARK = {};
      let partialText = '';
      const finishWrapper = (result) => {
        if (settled) return;
        settled = true;
        cleanupNativeListeners();
        listening = false;
        nativeActive = false;
        nativeStarted = false;
        stopping = false;
        if (activeFinish === finishWrapper) activeFinish = null;
        resolveDone(result);
      };
      activeFinish = finishWrapper;

      const addNativeListener = (eventName, handler) => {
        if (typeof plugin.addListener !== 'function') return;
        try {
          const h = plugin.addListener(eventName, handler);
          if (h) nativeHandles.push(h);
        } catch (_) {}
      };

      const handleStartResult = (res) => {
        if (settled) return;
        if (cancelled) {
          finishWrapper({ ok: false, code: 'CANCELLED', cancelled: true });
          return;
        }
        if (res && res.cancelled) {
          listening = false;
          nativeActive = false;
          nativeStarted = false;
          safe(onState, 'idle');
          finishWrapper({ ok: false, code: 'CANCELLED', cancelled: true });
          return;
        }
        if (res && res.ok === false) {
          listening = false;
          nativeActive = false;
          nativeStarted = false;
          safe(onState, 'idle');
          const code = String(res.code || 'ERROR');
          const msg = String(res.error || res.message || 'Voice input could not start. You can keep typing your question.');
          safe(onError, msg, code);
          finishWrapper({ ok: false, code, error: msg, backend: 'android-native' });
          return;
        }
        nativeStarted = true;
        if (!cancelled) safe(onState, 'listening');
      };

      const handleStartError = (err) => {
        if (settled) return;
        if (cancelled) {
          finishWrapper({ ok: false, code: 'CANCELLED', cancelled: true });
          return;
        }
        listening = false;
        nativeActive = false;
        nativeStarted = false;
        safe(onState, 'idle');
        const raw = (err && err.message) ? String(err.message) : String(err || '');
        const errCode = (err && err.code) ? String(err.code) : (/permission|denied/i.test(raw) ? 'PERMISSION_DENIED' : 'ERROR');
        const denied = errCode === 'PERMISSION_DENIED' || /permission|denied/i.test(raw);
        const msg = denied
          ? 'Microphone permission denied. Enable Microphone access in Android Settings to use voice input.'
          : (raw || 'Voice input could not start. You can keep typing your question.');
        safe(onError, msg, denied ? 'PERMISSION_DENIED' : errCode);
        finishWrapper({ ok: false, code: denied ? 'PERMISSION_DENIED' : errCode, error: msg, backend: 'android-native' });
      };

      try {
        listening = true;
        nativeActive = true;
        nativeStarted = false;
        onState('requesting');

        addNativeListener('voiceState', (ev) => {
          if (cancelled || !listening) return;
          const st = String((ev && ev.state) || '');
          if (st === 'listening' || st === 'speaking') onState('listening');
          else if (st === 'processing') onState('processing');
          else if (st === 'requesting') onState('requesting');
        });
        addNativeListener('voicePartial', (ev) => {
          if (cancelled || !listening) return;
          const text = String((ev && ev.text) || '').trim();
          if (!text) return;
          partialText = text;
          safe(onPartial, text);
          safe(onTranscript, text, false);
        });
        addNativeListener('voiceFinal', (ev) => {
          if (cancelled || !listening) return;
          const text = String((ev && ev.text) || partialText || '').trim();
          listening = false;
          nativeActive = false;
          nativeStarted = false;
          safe(onState, 'idle');
          if (!text) {
            const msg = 'No speech detected. Tap the microphone and try speaking again.';
            safe(onError, msg, 'NO_SPEECH');
            finishWrapper({ ok: false, code: 'NO_SPEECH', error: msg, backend: 'android-native' });
            return;
          }
          safe(onTranscript, text, true);
          finishWrapper({ ok: true, text, backend: 'android-native' });
        });
        addNativeListener('voiceError', (ev) => {
          if (cancelled || !listening) return;
          const code = String((ev && ev.code) || 'ERROR');
          const msg = String((ev && ev.message) || 'Voice input failed. You can type your question instead.');
          listening = false;
          nativeActive = false;
          nativeStarted = false;
          safe(onState, 'idle');
          safe(onError, msg, code);
          finishWrapper({ ok: false, code, error: msg, backend: 'android-native' });
        });

        // Let asynchronous Capacitor listener registration finish before starting recognition,
        // but return `done` immediately so cancel() resolves even if the plugin start call stays pending.
        const handles = nativeHandles.slice();
        Promise.resolve()
          .then(() => Promise.all(handles.map((h) => Promise.resolve(h).catch(() => null))))
          .then(() => {
            if (settled || cancelled) {
              finishWrapper({ ok: false, code: 'CANCELLED', cancelled: true });
              return CANCELLED_MARK;
            }
            return plugin.startVoiceInput({ lang: (typeof navigator !== 'undefined' && navigator.language) || 'en-US' });
          })
          .then((res) => {
            if (settled || res === CANCELLED_MARK) return;
            handleStartResult(res);
          }, handleStartError);
        return done;
      } catch (err) {
        handleStartError(err);
        return done;
      }
    }

    function startWeb(callbacks) {
      const onState = typeof callbacks.onState === 'function' ? callbacks.onState : () => {};
      const onTranscript = typeof callbacks.onTranscript === 'function' ? callbacks.onTranscript : () => {};
      const onPartial = typeof callbacks.onPartial === 'function' ? callbacks.onPartial : () => {};
      const onError = typeof callbacks.onError === 'function' ? callbacks.onError : () => {};
      const Ctor = getWebSpeechCtor();
      if (!Ctor) {
        onState('idle');
        const msg = 'Speech recognition is not supported on this device or browser. You can keep typing your question.';
        onError(msg, 'UNAVAILABLE');
        return { ok: false, code: 'UNAVAILABLE', error: msg };
      }
      try {
        const rec = new Ctor();
        webRec = rec;
        rec.lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
        rec.interimResults = true;
        rec.continuous = false;
        rec.maxAlternatives = 1;

        listening = true;
        onState('listening');

        let finalText = '';
        let interimText = '';
        let gotError = false;

        rec.onresult = (ev) => {
          if (cancelled || !listening) return;
          let interim = '';
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const t = ev.results[i][0] ? String(ev.results[i][0].transcript || '') : '';
            if (ev.results[i].isFinal) finalText += (finalText ? ' ' : '') + t.trim();
            else interim += t;
          }
          interimText = interim.trim();
          const combined = (finalText + (interimText ? (finalText ? ' ' : '') + interimText : '')).trim();
          if (combined) {
            safe(onPartial, combined);
            onTranscript(combined, false);
          }
        };

        rec.onerror = (ev) => {
          if (cancelled) return;
          gotError = true;
          const code = (ev && ev.error) || 'error';
          listening = false;
          webRec = null;
          onState('idle');
          let msg = '';
          if (code === 'not-allowed' || code === 'service-not-allowed') {
            msg = 'Microphone permission denied or blocked. Allow microphone access to use voice input.';
          } else if (code === 'no-speech') {
            msg = 'No speech detected. Tap the microphone and try speaking again.';
          } else if (code === 'network') {
            msg = 'Speech recognition requires a network connection on this browser. You can type your question instead.';
          } else if (code === 'audio-capture') {
            msg = 'No microphone was found on this device.';
          } else if (code === 'aborted') {
            msg = 'Voice input was interrupted. Tap the microphone to try again.';
          } else {
            msg = `Voice input error (${code}). You can type your question instead.`;
          }
          if (msg) {
            const errCode = (code === 'not-allowed' || code === 'service-not-allowed') ? 'PERMISSION_DENIED' : String(code).toUpperCase();
            onError(msg, errCode);
          }
        };

        rec.onend = () => {
          if (webRec === rec) webRec = null;
          const wasListening = listening;
          listening = false;
          if (cancelled) return;
          onState('idle');
          if (gotError) return;
          const text = (finalText + (interimText ? (finalText ? ' ' : '') + interimText : '')).trim();
          if (text) onTranscript(text, true);
          else if (wasListening) onError('No speech detected. Tap the microphone and try speaking again.', 'NO_SPEECH');
        };

        rec.start();
        return { ok: true, backend: 'web-speech' };
      } catch (err) {
        listening = false;
        webRec = null;
        onState('idle');
        const msg = (err && err.message) || 'Could not start microphone.';
        onError(msg, 'ERROR');
        return { ok: false, code: 'ERROR', error: msg };
      }
    }

    async function start(callbacks) {
      callbacks = callbacks || {};
      const onError = typeof callbacks.onError === 'function' ? callbacks.onError : () => {};
      if (listening) { stop(); return { ok: true, stopped: true }; }
      cancelled = false;
      stopping = false;
      activeCallbacks = callbacks;

      const cap = getCapability();
      if (!cap.available) {
        safe(callbacks.onState, 'idle');
        const reason = cap.reason || 'Speech recognition is unavailable.';
        onError(reason, 'UNAVAILABLE');
        return { ok: false, code: 'UNAVAILABLE', error: reason };
      }
      if (cap.backend === 'android-native') return startNative(callbacks);
      return startWeb(callbacks);
    }

    return { start, stop, cancel, isListening };
  }

  return {
    getCapability,
    createSessionController
  };
});
