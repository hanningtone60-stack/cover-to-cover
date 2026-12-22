'use strict';
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'www', 'sounds');
const rawDir = path.join(rootDir, 'android', 'app', 'src', 'main', 'res', 'raw');
const SR = 22050;

function writeWav(filePath, samples) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function synth(durSec, fn) {
  const len = Math.floor(SR * durSec);
  const arr = new Float32Array(len);
  for (let i = 0; i < len; i++) arr[i] = fn(i / SR, durSec);
  return arr;
}

function env(t, start, dur, attack = 0.012, release = 0.04) {
  if (t < start || t > start + dur) return 0;
  const x = t - start;
  return Math.min(1, x / attack, (dur - x) / release);
}

if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

writeWav(path.join(outDir, 'alarm_classic.wav'), synth(1.4, (t) => {
  let v = 0;
  for (let k = 0; k < 4; k++) {
    const e = env(t, k * 0.24, 0.16, 0.01, 0.03);
    if (e > 0) {
      const f = k % 2 === 0 ? 880 : 1046.5;
      v += e * 0.45 * (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(2 * Math.PI * f * 2 * t));
    }
  }
  return v;
}));

writeWav(path.join(outDir, 'alarm_bell.wav'), synth(1.6, (t) => {
  let v = 0;
  [0.0, 0.55].forEach((s, idx) => {
    if (t >= s) {
      const x = t - s;
      const decay = Math.exp(-3.4 * x) * Math.min(1, x / 0.008);
      const base = idx === 0 ? 784 : 1046.5;
      v += decay * 0.52 * (Math.sin(2 * Math.PI * base * x) + 0.4 * Math.sin(2 * Math.PI * base * 2.01 * x) + 0.2 * Math.sin(2 * Math.PI * base * 3.0 * x));
    }
  });
  return v;
}));

writeWav(path.join(outDir, 'alarm_pulse.wav'), synth(1.2, (t) => {
  let v = 0;
  [0.0, 0.18, 0.36, 0.65, 0.83].forEach((s) => {
    const e = env(t, s, 0.12, 0.006, 0.02);
    if (e > 0) v += e * 0.55 * (Math.sin(2 * Math.PI * 1174.66 * t) + 0.25 * Math.sin(2 * Math.PI * 2349.32 * t));
  });
  return v;
}));

writeWav(path.join(outDir, 'chime_soft.wav'), synth(1.4, (t) => {
  let v = 0;
  [[0.0, 523.25], [0.16, 659.25], [0.32, 783.99]].forEach(([s, f]) => {
    if (t >= s) {
      const x = t - s;
      const d = Math.exp(-3.2 * x) * Math.min(1, x / 0.015);
      v += d * 0.38 * (Math.sin(2 * Math.PI * f * x) + 0.22 * Math.sin(2 * Math.PI * f * 2 * x));
    }
  });
  return v;
}));

console.log('Generated www/sounds:', fs.readdirSync(outDir).map(n => n + ':' + fs.statSync(path.join(outDir, n)).size).join(', '));

if (fs.existsSync(path.join(rootDir, 'android', 'app', 'src', 'main', 'res'))) {
  try {
    if (!fs.existsSync(rawDir)) fs.mkdirSync(rawDir, { recursive: true });
    for (const n of fs.readdirSync(outDir)) {
      if (n.endsWith('.wav')) fs.copyFileSync(path.join(outDir, n), path.join(rawDir, n));
    }
    console.log('Synced to android/app/src/main/res/raw:', fs.readdirSync(rawDir).join(', '));
  } catch (e) {
    console.log('Note: run outside sandbox (or `npm run android:configure`) to copy WAVs to android/app/src/main/res/raw:', e.message);
  }
}
