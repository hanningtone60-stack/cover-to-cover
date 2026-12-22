/* Cover to Cover — Cross-Platform AI Tutor Voice Input Controller
 * Supports:
 *  1. Native Android SpeechRecognizer via Capacitor plugin `SafDiscovery` (with runtime RECORD_AUDIO permission)
 *  2. Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) fallback on supported WebViews/browsers
 *  3. Clear unavailable/denied fallback messaging — never silently records and never breaks typed input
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
    let webRec = null;
    let nativeActive = false;

    function isListening() { return listening; }

    function stop() {
      if (!listening) return;
      listening = false;
      cancelled = false;
      if (webRec) {
        try { webRec.stop(); } catch (_) {}
        webRec = null;
      }
      if (nativeActive) {
        nativeActive = false;
        const p = getNativePlugin();
        if (p && typeof p.stopVoiceInput === 'function') {
          try { p.stopVoiceInput(); } catch (_) {}
        }
      }
    }

    function cancel() {
      if (!listening) return;
      listening = false;
      cancelled = true;
      if (webRec) {
        try { webRec.abort(); } catch (_) {}
        webRec = null;
      }
      if (nativeActive) {
        nativeActive = false;
        const p = getNativePlugin();
        if (p && typeof p.stopVoiceInput === 'function') {
          try { p.stopVoiceInput(); } catch (_) {}
        }
      }
    }

    async function start(callbacks) {
      callbacks = callbacks || {};
      const onState = typeof callbacks.onState === 'function' ? callbacks.onState : () => {};
      const onTranscript = typeof callbacks.onTranscript === 'function' ? callbacks.onTranscript : () => {};
      const onError = typeof callbacks.onError === 'function' ? callbacks.onError : () => {};

      if (listening) { stop(); return { ok: true, stopped: true }; }
      cancelled = false;

      const cap = getCapability();
      if (!cap.available) {
        onState('idle');
        onError(cap.reason || 'Speech recognition is unavailable.');
        return { ok: false, code: 'UNAVAILABLE', error: cap.reason };
      }

      // 1. Native Android SpeechRecognizer (works offline/on-device when installed, asks mic permission)
      if (cap.backend === 'android-native') {
        const plugin = getNativePlugin();
        try {
          listening = true;
          nativeActive = true;
          onState('listening');
          const res = await plugin.startVoiceInput({ lang: (typeof navigator !== 'undefined' && navigator.language) || 'en-US' });
          nativeActive = false;
          listening = false;
          if (cancelled) { onState('idle'); return { ok: false, code: 'CANCELLED' }; }
          onState('idle');
          const text = String((res && res.text) || '').trim();
          if (text) onTranscript(text, true);
          else if (res && res.cancelled) return { ok: false, code: 'CANCELLED' };
          return { ok: true, text };
        } catch (err) {
          nativeActive = false;
          listening = false;
          onState('idle');
          const msg = (err && err.message) ? String(err.message) : 'Voice input failed.';
          const denied = /permission|denied/i.test(msg);
          onError(denied ? 'Microphone permission denied. Enable Microphone access in Android Settings to use voice input.' : msg);
          return { ok: false, code: denied ? 'PERMISSION_DENIED' : 'ERROR', error: msg };
        }
      }

      // 2. Web Speech API
      const Ctor = getWebSpeechCtor();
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
        let gotError = false;

        rec.onresult = (ev) => {
          if (cancelled) return;
          let interim = '';
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const t = ev.results[i][0] ? ev.results[i][0].transcript : '';
            if (ev.results[i].isFinal) finalText += (finalText ? ' ' : '') + t.trim();
            else interim += t;
          }
          const combined = (finalText + (interim ? (finalText ? ' ' : '') + interim : '')).trim();
          if (combined) onTranscript(combined, false);
        };

        rec.onerror = (ev) => {
          gotError = true;
          const code = (ev && ev.error) || 'error';
          listening = false;
          webRec = null;
          onState('idle');
          if (cancelled || code === 'aborted') return;
          if (code === 'not-allowed' || code === 'service-not-allowed') {
            onError('Microphone permission denied or blocked. Allow microphone access to use voice input.');
          } else if (code === 'no-speech') {
            onError('No speech detected. Tap the microphone and try speaking again.');
          } else if (code === 'network') {
            onError('Speech recognition requires a network connection on this browser. You can type your question instead.');
          } else if (code === 'audio-capture') {
            onError('No microphone was found on this device.');
          } else {
            onError(`Voice input error (${code}). You can type your question instead.`);
          }
        };

        rec.onend = () => {
          listening = false;
          webRec = null;
          onState('idle');
          if (!cancelled && !gotError && finalText.trim()) {
            onTranscript(finalText.trim(), true);
          }
        };

        rec.start();
        return { ok: true, backend: 'web-speech' };
      } catch (err) {
        listening = false;
        webRec = null;
        onState('idle');
        const msg = (err && err.message) || 'Could not start microphone.';
        onError(msg);
        return { ok: false, code: 'ERROR', error: msg };
      }
    }

    return { start, stop, cancel, isListening };
  }

  return {
    getCapability,
    createSessionController
  };
});
