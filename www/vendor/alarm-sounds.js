/* Offline Alarm & Reminder Audio Engine for Cover to Cover (Phase 5) */
(function (global) {
  'use strict';

  const SAMPLE_RATE = 22050;
  const PRESETS = {
    classic_alarm: {
      id: 'classic_alarm',
      label: 'Classic Alarm',
      file: 'alarm_classic.wav',
      androidRaw: 'alarm_classic',
      loopDefault: true
    },
    bell_chime: {
      id: 'bell_chime',
      label: 'Study Bell',
      file: 'alarm_bell.wav',
      androidRaw: 'alarm_bell',
      loopDefault: true
    },
    pulse_alert: {
      id: 'pulse_alert',
      label: 'Digital Pulse',
      file: 'alarm_pulse.wav',
      androidRaw: 'alarm_pulse',
      loopDefault: true
    },
    soft_chime: {
      id: 'soft_chime',
      label: 'Gentle Chime',
      file: 'chime_soft.wav',
      androidRaw: 'chime_soft',
      loopDefault: false
    },
    system: {
      id: 'system',
      label: 'System Default + Audible Alert',
      file: null,
      androidRaw: null,
      loopDefault: false
    },
    silent: {
      id: 'silent',
      label: 'Silent (Visual / Vibrate only)',
      file: null,
      androidRaw: null,
      loopDefault: false
    }
  };

  const VIBRATIONS = {
    default: { alarm: [350, 140, 350, 140, 350], reminder: [220, 100, 220] },
    short: { alarm: [160, 100, 160], reminder: [140] },
    strong: { alarm: [500, 140, 500, 140, 500], reminder: [360, 120, 360] },
    off: { alarm: [], reminder: [] }
  };

  let actx = null;
  const blobCache = new Map();
  let active = null; // { token, id, loop, audioEl, webTimer, vibeTimer, mode, fallbackUsed }
  let seqToken = 0;

  function normalizePresetId(id) {
    if (id === 'chime') return 'soft_chime';
    return PRESETS[id] ? id : 'system';
  }

  function resolveEffectivePreset(soundOpt, kind) {
    const id = normalizePresetId(soundOpt);
    if (id === 'system') return kind === 'alarm' ? 'classic_alarm' : 'soft_chime';
    return id;
  }

  function getPresetList() {
    return [
      PRESETS.system,
      PRESETS.classic_alarm,
      PRESETS.bell_chime,
      PRESETS.pulse_alert,
      PRESETS.soft_chime,
      PRESETS.silent
    ];
  }

  function env(t, start, dur, attack, release) {
    if (t < start || t > start + dur) return 0;
    const x = t - start;
    return Math.min(1, x / (attack || 0.012), (dur - x) / (release || 0.04));
  }

  function buildPcmWavBlobUrl(presetId) {
    if (blobCache.has(presetId)) return blobCache.get(presetId);
    const durMap = { classic_alarm: 1.4, bell_chime: 1.6, pulse_alert: 1.2, soft_chime: 1.4 };
    const durSec = durMap[presetId] || 1.4;
    const len = Math.floor(SAMPLE_RATE * durSec);
    const samples = new Float32Array(len);

    for (let i = 0; i < len; i++) {
      const t = i / SAMPLE_RATE;
      let v = 0;
      if (presetId === 'classic_alarm') {
        for (let k = 0; k < 4; k++) {
          const e = env(t, k * 0.24, 0.16, 0.01, 0.03);
          if (e > 0) {
            const f = k % 2 === 0 ? 880 : 1046.5;
            v += e * 0.45 * (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(2 * Math.PI * f * 2 * t));
          }
        }
      } else if (presetId === 'bell_chime') {
        [0.0, 0.55].forEach((s, idx) => {
          if (t >= s) {
            const x = t - s;
            const decay = Math.exp(-3.4 * x) * Math.min(1, x / 0.008);
            const base = idx === 0 ? 784 : 1046.5;
            v += decay * 0.52 * (Math.sin(2 * Math.PI * base * x) + 0.4 * Math.sin(2 * Math.PI * base * 2.01 * x) + 0.2 * Math.sin(2 * Math.PI * base * 3.0 * x));
          }
        });
      } else if (presetId === 'pulse_alert') {
        [0.0, 0.18, 0.36, 0.65, 0.83].forEach((s) => {
          const e = env(t, s, 0.12, 0.006, 0.02);
          if (e > 0) v += e * 0.55 * (Math.sin(2 * Math.PI * 1174.66 * t) + 0.25 * Math.sin(2 * Math.PI * 2349.32 * t));
        });
      } else {
        [[0.0, 523.25], [0.16, 659.25], [0.32, 783.99]].forEach(([s, f]) => {
          if (t >= s) {
            const x = t - s;
            const d = Math.exp(-3.2 * x) * Math.min(1, x / 0.015);
            v += d * 0.38 * (Math.sin(2 * Math.PI * f * x) + 0.22 * Math.sin(2 * Math.PI * f * 2 * x));
          }
        });
      }
      samples[i] = v;
    }

    const dataBytes = len * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const dv = new DataView(buf);
    const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(off + i, str.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, SAMPLE_RATE, true);
    dv.setUint32(28, SAMPLE_RATE * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeStr(36, 'data');
    dv.setUint32(40, dataBytes, true);
    for (let i = 0; i < len; i++) {
      const c = Math.max(-1, Math.min(1, samples[i]));
      dv.setInt16(44 + i * 2, Math.round(c * 32767), true);
    }

    const blob = new Blob([buf], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    blobCache.set(presetId, url);
    return url;
  }

  function unlock() {
    try {
      if (!actx) {
        const Ctx = global.AudioContext || global.webkitAudioContext;
        if (Ctx) actx = new Ctx();
      }
      if (actx && actx.state === 'suspended') {
        return actx.resume().then(() => actx).catch(() => null);
      }
      return Promise.resolve(actx);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function playWebAudioBurst(presetId) {
    return unlock().then((ctx) => {
      if (!ctx || ctx.state !== 'running') return false;
      const now = ctx.currentTime;
      const tone = (freq, start, durSec, type, vol) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type || 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(vol, start + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + durSec);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + durSec + 0.03);
      };
      if (presetId === 'classic_alarm') {
        for (let i = 0; i < 4; i++) tone(i % 2 === 0 ? 880 : 1046.5, now + i * 0.22, 0.16, 'triangle', 0.28);
      } else if (presetId === 'bell_chime') {
        tone(784, now, 0.52, 'sine', 0.25);
        tone(1046.5, now + 0.5, 0.65, 'sine', 0.25);
      } else if (presetId === 'pulse_alert') {
        [0, 0.18, 0.36, 0.65, 0.83].forEach((d) => tone(1174.66, now + d, 0.11, 'square', 0.18));
      } else {
        tone(523.25, now, 0.45, 'sine', 0.22);
        tone(659.25, now + 0.16, 0.48, 'sine', 0.22);
        tone(783.99, now + 0.32, 0.65, 'sine', 0.22);
      }
      return true;
    }).catch(() => false);
  }

  function canVibrate() {
    try {
      if (!global.navigator || typeof global.navigator.vibrate !== 'function') return false;
      if (global.navigator.userActivation && !global.navigator.userActivation.hasBeenActive) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function vibratePattern(vibeSetting, kind) {
    const profile = VIBRATIONS[vibeSetting] || VIBRATIONS.default;
    const pat = kind === 'alarm' ? profile.alarm : profile.reminder;
    if (!pat || !pat.length || !canVibrate()) return [];
    try {
      global.navigator.vibrate(pat);
    } catch (e) {}
    return pat;
  }

  function stop() {
    seqToken++;
    if (active) {
      if (active.webTimer) clearInterval(active.webTimer);
      if (active.vibeTimer) clearInterval(active.vibeTimer);
      if (active.audioEl) {
        try {
          active.audioEl.pause();
          active.audioEl.currentTime = 0;
          active.audioEl.removeAttribute('src');
        } catch (e) {}
      }
      active = null;
    }
    if (canVibrate()) {
      try { global.navigator.vibrate(0); } catch (e) {}
    }
  }

  /**
   * Play an alarm, reminder, or preview sound without duplicating streams.
   * Uses bundled WAV file if specified/available, falling back cleanly to
   * generated offline PCM Blob WAV and WebAudio synthesis.
   */
  async function play(opts) {
    const o = opts || {};
    const kind = o.kind === 'alarm' ? 'alarm' : 'reminder';
    const rawSound = normalizePresetId(o.sound || 'system');
    const eff = resolveEffectivePreset(rawSound, kind);
    const loop = o.loop !== undefined ? !!o.loop : (kind === 'alarm');
    const vibeOpt = o.vibrate || 'default';

    stop();
    const token = ++seqToken;
    const state = {
      token,
      id: eff,
      requested: rawSound,
      loop,
      mode: eff === 'silent' ? 'silent' : 'pending',
      fallbackUsed: false,
      audioEl: null,
      webTimer: 0,
      vibeTimer: 0
    };
    active = state;

    const vibPat = vibratePattern(vibeOpt, kind);
    if (loop && vibPat.length) {
      state.vibeTimer = setInterval(() => {
        if (!active || active.token !== token) return;
        vibratePattern(vibeOpt, kind);
      }, 1700);
    }

    if (eff === 'silent') {
      return { ok: true, mode: 'silent', id: eff, fallbackUsed: false };
    }

    const startWebAudioFallback = async (reason) => {
      if (!active || active.token !== token) return { ok: false, cancelled: true };
      state.fallbackUsed = true;
      const started = await playWebAudioBurst(eff);
      if (!active || active.token !== token) return { ok: false, cancelled: true };
      state.mode = started ? 'webaudio-fallback' : 'visual-only';
      if (loop && started) {
        state.webTimer = setInterval(() => {
          if (!active || active.token !== token) return;
          playWebAudioBurst(eff);
        }, 1600);
      }
      return { ok: true, mode: state.mode, id: eff, fallbackUsed: true, reason: reason || '' };
    };

    const tryAudioUrl = (src) => new Promise((resolve) => {
      if (!active || active.token !== token || typeof Audio === 'undefined') {
        resolve(false);
        return;
      }
      let settled = false;
      const el = new Audio();
      el.preload = 'auto';
      el.loop = !!loop;
      el.src = src;
      state.audioEl = el;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      el.addEventListener('error', () => finish(false), { once: true });
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => finish(true)).catch(() => finish(false));
      } else {
        finish(true);
      }
    });

    // Optional custom URL override (e.g. testing missing file handling or custom file path)
    if (o.srcOverride) {
      const okOverride = await tryAudioUrl(o.srcOverride);
      if (!active || active.token !== token) return { ok: false, cancelled: true };
      if (okOverride) {
        state.mode = 'audio-file';
        return { ok: true, mode: state.mode, id: eff, fallbackUsed: false };
      }
      state.fallbackUsed = true;
    }

    // Play synthesized offline PCM WAV via <audio>
    const blobUrl = buildPcmWavBlobUrl(eff);
    const okBlob = await tryAudioUrl(blobUrl);
    if (!active || active.token !== token) return { ok: false, cancelled: true };
    if (okBlob) {
      state.mode = state.fallbackUsed ? 'blob-wav-fallback' : 'blob-wav';
      if (!loop && state.audioEl) {
        state.audioEl.addEventListener('ended', () => {
          if (active && active.token === token) stop();
        }, { once: true });
      }
      return { ok: true, mode: state.mode, id: eff, fallbackUsed: state.fallbackUsed };
    }

    return startWebAudioFallback('audio-element-unavailable');
  }

  function getStatus() {
    return active ? {
      playing: true,
      id: active.id,
      requested: active.requested,
      mode: active.mode,
      loop: active.loop,
      fallbackUsed: active.fallbackUsed
    } : { playing: false };
  }

  global.CtcAlarmAudio = {
    PRESETS,
    VIBRATIONS,
    getPresetList,
    normalizePresetId,
    resolveEffectivePreset,
    unlock,
    play,
    stop,
    getStatus
  };
})(window);
