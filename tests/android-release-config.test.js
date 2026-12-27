'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function copy(rel, destRoot) {
  const src = path.join(rootDir, rel);
  const dest = path.join(destRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

test('Android release templates retain Batch 3/4 native features and full manifest rules', () => {
  const plugin = read('android-plugins/SafDiscoveryPlugin.java');
  const activity = read('android-plugins/MainActivity.java');
  const manifest = read('android-plugins/AndroidManifest.xml');

  // Plugin methods required by current web app and Batch 3/4 native flows.
  for (const method of [
    'getPendingImports', 'getStorageStatus', 'hashUri',
    'getVoiceStatus', 'cancelVoiceInput', 'startVoiceInput', 'stopVoiceInput'
  ]) {
    assert.match(plugin, new RegExp(`public void ${method}\\(PluginCall call\\)`), `missing plugin method: ${method}`);
  }
  assert.match(plugin, /MAX_BYTES = 1024L \* 1024 \* 1024/);
  assert.match(plugin, /readDocChunk/);

  // Pending Open-with/share queue belongs to the tracked MainActivity template.
  assert.match(activity, /MAX_PENDING_IMPORTS = 32/);
  assert.match(activity, /drainPendingImports\(\)/);
  assert.match(activity, /SafDiscoveryPlugin\.notifyPendingImportsAvailable\(\)/);
  assert.doesNotMatch(activity, /captureOpenIntent/);

  // Full manifest rules must survive clean scaffold/configure.
  assert.match(manifest, /android:scheme="com\.callifae\.covertocover"/);
  assert.match(manifest, /android:scheme="covertocover"/);
  assert.match(manifest, /com\.googleusercontent\.apps\./);
  assert.match(manifest, /android\.intent\.action\.SEND_MULTIPLE/);
  for (const mime of [
    'application/pdf', 'application/x-pdf', 'application/epub+zip',
    'application/json', 'application/octet-stream', 'audio/mpeg', 'audio/mp4',
    'video/mp4', 'application/vnd.oasis.opendocument.text'
  ]) {
    assert.ok(manifest.includes(`android:mimeType="${mime}"`), `missing MIME filter: ${mime}`);
  }
  for (const permission of [
    'INTERNET', 'RECORD_AUDIO', 'POST_NOTIFICATIONS', 'SCHEDULE_EXACT_ALARM',
    'USE_EXACT_ALARM', 'VIBRATE', 'WAKE_LOCK', 'RECEIVE_BOOT_COMPLETED'
  ]) {
    assert.match(manifest, new RegExp(`android\\.permission\\.${permission}`), `missing permission: ${permission}`);
  }
  assert.match(manifest, /<uses-feature android:name="android\.hardware\.microphone" android:required="false"\s*\/>/);
  assert.match(manifest, /<queries>[\s\S]*android\.speech\.RecognitionService[\s\S]*<\/queries>/);
});

test('configure-android.js regenerates native templates into a clean scaffold idempotently', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctc-android-config-'));
  try {
    for (const rel of [
      'scripts/configure-android.js',
      'scripts/generate-sounds.js',
      'android-plugins/SafDiscoveryPlugin.java',
      'android-plugins/MainActivity.java',
      'android-plugins/AndroidManifest.xml',
      'android-version.json',
      'www/supabase-config.js'
    ]) copy(rel, tmp);

    // Minimal Capacitor-like scaffold: stale manifest and stub MainActivity.
    const manifestTarget = path.join(tmp, 'android/app/src/main/AndroidManifest.xml');
    fs.mkdirSync(path.dirname(manifestTarget), { recursive: true });
    fs.writeFileSync(manifestTarget, [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
      '  <application><activity android:name=".MainActivity" /></application>',
      '  <uses-permission android:name="android.permission.INTERNET" />',
      '</manifest>'
    ].join('\n'));

    const javaDir = path.join(tmp, 'android/app/src/main/java/com/callifae/covertocover');
    fs.mkdirSync(javaDir, { recursive: true });
    fs.writeFileSync(path.join(javaDir, 'MainActivity.java'), 'package com.callifae.covertocover;\npublic class MainActivity {}\n');
    fs.writeFileSync(path.join(javaDir, 'SafDiscoveryPlugin.java'), '// stale generated plugin\n');
    fs.writeFileSync(path.join(tmp, 'android/app/build.gradle'), [
      'android {',
      '    defaultConfig {',
      '        applicationId "com.callifae.covertocover"',
      '        versionCode 8',
      '        versionName "1.0.7"',
      '    }',
      '    buildTypes {',
      '        release {',
      '            minifyEnabled false',
      '        }',
      '    }',
      '}',
      ''
    ].join('\n'));

    const run = () => execFileSync(process.execPath, [path.join(tmp, 'scripts/configure-android.js')], {
      cwd: tmp,
      stdio: 'pipe'
    });
    run();
    const firstGradle = fs.readFileSync(path.join(tmp, 'android/app/build.gradle'), 'utf8');
    run();
    const secondGradle = fs.readFileSync(path.join(tmp, 'android/app/build.gradle'), 'utf8');

    // Generated native files come from tracked templates, not stale scaffold content.
    assert.equal(sha256(path.join(javaDir, 'SafDiscoveryPlugin.java')), sha256(path.join(rootDir, 'android-plugins/SafDiscoveryPlugin.java')));
    assert.equal(sha256(path.join(javaDir, 'MainActivity.java')), sha256(path.join(rootDir, 'android-plugins/MainActivity.java')));
    assert.equal(sha256(manifestTarget), sha256(path.join(rootDir, 'android-plugins/AndroidManifest.xml')));

    const generatedManifest = fs.readFileSync(manifestTarget, 'utf8');
    assert.match(generatedManifest, /android\.intent\.action\.SEND_MULTIPLE/);
    assert.match(generatedManifest, /android\.speech\.RecognitionService/);
    assert.match(generatedManifest, /android\.permission\.USE_EXACT_ALARM/);
    assert.match(generatedManifest, /android:scheme="com\.callifae\.covertocover"/);

    const generatedGradle = firstGradle;
    assert.match(generatedGradle, /versionCode \d+/);
    assert.match(generatedGradle, /versionName "[^"]+"/);
    assert.equal((generatedGradle.match(/BEGIN PERSISTENT RELEASE SIGNING/g) || []).length, 1);
    assert.equal((generatedGradle.match(/BEGIN RELEASE SIGNING GUARD/g) || []).length, 1);
    assert.equal(secondGradle, firstGradle, 'configure script must be idempotent');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('existing generated Android project matches tracked templates when present', () => {
  const pairs = [
    ['android-plugins/SafDiscoveryPlugin.java', 'android/app/src/main/java/com/callifae/covertocover/SafDiscoveryPlugin.java'],
    ['android-plugins/MainActivity.java', 'android/app/src/main/java/com/callifae/covertocover/MainActivity.java'],
    ['android-plugins/AndroidManifest.xml', 'android/app/src/main/AndroidManifest.xml']
  ];
  if (!fs.existsSync(path.join(rootDir, 'android/app/build.gradle'))) return;
  for (const [templateRel, generatedRel] of pairs) {
    assert.equal(
      sha256(path.join(rootDir, generatedRel)),
      sha256(path.join(rootDir, templateRel)),
      `generated Android file is stale: ${generatedRel}`
    );
  }
});
