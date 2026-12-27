'use strict';
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const androidDir = path.join(rootDir, 'android');
const appGradlePath = path.join(androidDir, 'app', 'build.gradle');
const manifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
const javaPkgDir = path.join(androidDir, 'app', 'src', 'main', 'java', 'com', 'callifae', 'covertocover');
const safSrcPath = path.join(rootDir, 'android-plugins', 'SafDiscoveryPlugin.java');
const mainActSrcPath = path.join(rootDir, 'android-plugins', 'MainActivity.java');
const manifestSrcPath = path.join(rootDir, 'android-plugins', 'AndroidManifest.xml');
const versionPath = path.join(rootDir, 'android-version.json');

if (!fs.existsSync(appGradlePath)) {
  throw new Error('android/app/build.gradle not found. Run `npx cap add android` first.');
}

// 0. Install tracked native templates (source of truth for clean builds)
if (!fs.existsSync(javaPkgDir)) {
  throw new Error('Android Java package directory not found. Run `npx cap add android` first.');
}
if (!fs.existsSync(path.dirname(manifestPath))) {
  throw new Error('Android manifest directory not found. Run `npx cap add android` first.');
}
for (const src of [safSrcPath, mainActSrcPath, manifestSrcPath]) {
  if (!fs.existsSync(src)) throw new Error(`Missing Android template: ${src}`);
}
fs.copyFileSync(safSrcPath, path.join(javaPkgDir, 'SafDiscoveryPlugin.java'));
fs.copyFileSync(mainActSrcPath, path.join(javaPkgDir, 'MainActivity.java'));
fs.copyFileSync(manifestSrcPath, manifestPath);
console.log('Installed tracked Android native templates: SafDiscoveryPlugin.java, MainActivity.java, AndroidManifest.xml');

// 0b. Generate offline alarm WAVs and sync into android/app/src/main/res/raw
try {
  require('./generate-sounds');
} catch (e) {
  console.warn('Warning: could not sync alarm WAV sounds:', e.message);
}

const ver = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
if (!Number.isInteger(ver.versionCode) || ver.versionCode < 1) {
  throw new Error('Invalid versionCode in android-version.json');
}
if (typeof ver.versionName !== 'string' || !ver.versionName.trim()) {
  throw new Error('Invalid versionName in android-version.json');
}

// 1. Ensure AndroidManifest.xml keeps notification, exact-alarm permissions, and OAuth deep link
if (fs.existsSync(manifestPath)) {
  let manifest = fs.readFileSync(manifestPath, 'utf8');
  let changed = false;
  const perms = [
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.SCHEDULE_EXACT_ALARM',
    'android.permission.USE_EXACT_ALARM',
    'android.permission.VIBRATE',
    'android.permission.WAKE_LOCK',
    'android.permission.RECEIVE_BOOT_COMPLETED',
    'android.permission.RECORD_AUDIO'
  ];
  const missing = perms.filter(p => !manifest.includes(p));
  if (missing.length) {
    const lines = missing.map(p => `    <uses-permission android:name="${p}" />`).join('\n') + '\n';
    manifest = manifest.replace(/(\s*<\/manifest>)/, '\n' + lines + '$1');
    changed = true;
    console.log('Added missing manifest permissions:', missing.join(', '));
  }
  if (!manifest.includes('android:scheme="com.callifae.covertocover"')) {
    const deepLinkFilter = [
      '            <intent-filter>',
      '                <action android:name="android.intent.action.VIEW" />',
      '                <category android:name="android.intent.category.DEFAULT" />',
      '                <category android:name="android.intent.category.BROWSABLE" />',
      '                <data android:scheme="com.callifae.covertocover" />',
      '            </intent-filter>'
    ].join('\n');
    manifest = manifest.replace(/(\s*<\/activity>)/, '\n' + deepLinkFilter + '$1');
    changed = true;
    console.log('Added OAuth deep link intent-filter to AndroidManifest.xml');
  }
  if (!manifest.includes('android:scheme="covertocover"')) {
    const altDeepLinkFilter = [
      '            <intent-filter>',
      '                <action android:name="android.intent.action.VIEW" />',
      '                <category android:name="android.intent.category.DEFAULT" />',
      '                <category android:name="android.intent.category.BROWSABLE" />',
      '                <data android:scheme="covertocover" />',
      '            </intent-filter>'
    ].join('\n');
    manifest = manifest.replace(/(\s*<\/activity>)/, '\n' + altDeepLinkFilter + '$1');
    changed = true;
    console.log('Added covertocover:// deep link intent-filter to AndroidManifest.xml');
  }
  const supaCfgPath = path.join(rootDir, 'www', 'supabase-config.js');
  if (fs.existsSync(supaCfgPath)) {
    const cfgTxt = fs.readFileSync(supaCfgPath, 'utf8');
    const cidMatch = /GOOGLE_ANDROID_CLIENT_ID\s*=\s*["']([^"']+)["']/.exec(cfgTxt);
    const rawCid = cidMatch ? cidMatch[1].trim() : '';
    const prefix = rawCid && !rawCid.startsWith('PASTE_')
      ? rawCid.replace(/\.apps\.googleusercontent\.com$/i, '').trim()
      : '';
    if (prefix) {
      const expectedScheme = `com.googleusercontent.apps.${prefix}`;
      if (manifest.includes('com.googleusercontent.apps.')) {
        const updated = manifest.replace(
          /<data\s+android:scheme="com\.googleusercontent\.apps\.[^"]+"(?:\s+android:path="\/oauth2redirect")?\s*\/>/,
          `<data android:scheme="${expectedScheme}" />`
        );
        if (updated !== manifest) {
          manifest = updated;
          changed = true;
          console.log('Updated Google OAuth reverse-DNS scheme in AndroidManifest.xml:', expectedScheme);
        }
      } else {
        const googleFilter = [
          '            <intent-filter>',
          '                <action android:name="android.intent.action.VIEW" />',
          '                <category android:name="android.intent.category.DEFAULT" />',
          '                <category android:name="android.intent.category.BROWSABLE" />',
          `                <data android:scheme="${expectedScheme}" />`,
          '            </intent-filter>'
        ].join('\n');
        manifest = manifest.replace(/(\s*<\/activity>)/, '\n' + googleFilter + '$1');
        changed = true;
        console.log('Added Google OAuth reverse-DNS intent-filter to AndroidManifest.xml:', expectedScheme);
      }
    }
  }
  if (!manifest.includes('android.intent.action.SEND_MULTIPLE')) {
    const docMimes = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/rtf',
      'application/vnd.oasis.opendocument.text',
      'application/vnd.oasis.opendocument.spreadsheet',
      'application/vnd.oasis.opendocument.presentation',
      'text/plain',
      'text/csv',
      'text/markdown',
      'image/*'
    ];
    const mimeLines = docMimes.map(m => `                <data android:mimeType="${m}" />`).join('\n');
    const openWithFilters = [
      '            <!-- Open With supported documents -->',
      '            <intent-filter>',
      '                <action android:name="android.intent.action.VIEW" />',
      '                <category android:name="android.intent.category.DEFAULT" />',
      '                <category android:name="android.intent.category.BROWSABLE" />',
      '                <data android:scheme="content" />',
      '                <data android:scheme="file" />',
      mimeLines,
      '            </intent-filter>',
      '            <intent-filter>',
      '                <action android:name="android.intent.action.SEND" />',
      '                <category android:name="android.intent.category.DEFAULT" />',
      mimeLines,
      '            </intent-filter>',
      '            <intent-filter>',
      '                <action android:name="android.intent.action.SEND_MULTIPLE" />',
      '                <category android:name="android.intent.category.DEFAULT" />',
      mimeLines,
      '            </intent-filter>'
    ].join('\n');
    manifest = manifest.replace(/(\s*<\/activity>)/, '\n' + openWithFilters + '$1');
    changed = true;
    console.log('Added Open With (VIEW / SEND / SEND_MULTIPLE) intent-filters to AndroidManifest.xml');
  }
  if (changed) fs.writeFileSync(manifestPath, manifest);
}

// 2. Patch android/app/build.gradle idempotently
let gradle = fs.readFileSync(appGradlePath, 'utf8');
if (!gradle.includes('applicationId "com.callifae.covertocover"')) {
  throw new Error('Safety abort: unexpected applicationId in android/app/build.gradle');
}

gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${ver.versionCode}`);
gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${ver.versionName}"`);

const signingBlock = `    // BEGIN PERSISTENT RELEASE SIGNING (managed by scripts/configure-android.js)
    signingConfigs {
        release {
            def ksPropsFile = file("../keystore.properties")
            def ksProps = new Properties()
            if (ksPropsFile.exists()) {
                ksPropsFile.withInputStream { ksProps.load(it) }
            }
            def ksPath = System.getenv("ANDROID_KEYSTORE_PATH") ?: ksProps.getProperty("storeFile")
            def ksPass = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: ksProps.getProperty("storePassword")
            def kAlias = System.getenv("ANDROID_KEY_ALIAS") ?: ksProps.getProperty("keyAlias")
            def kPass = System.getenv("ANDROID_KEY_PASSWORD") ?: ksProps.getProperty("keyPassword")
            if (ksPath && ksPass && kAlias && kPass) {
                storeFile file(ksPath)
                storePassword ksPass
                keyAlias kAlias
                keyPassword kPass
            }
        }
    }
    // END PERSISTENT RELEASE SIGNING`;

gradle = gradle.replace(/\r?\n\s*\/\/ BEGIN PERSISTENT RELEASE SIGNING[\s\S]*?\/\/ END PERSISTENT RELEASE SIGNING/, '');
gradle = gradle.replace(/(\s*buildTypes\s*\{)/, '\n' + signingBlock + '$1');

if (!gradle.includes('signingConfig signingConfigs.release')) {
  gradle = gradle.replace(
    /(release\s*\{[\s\S]*?minifyEnabled\s+\w+)/,
    '$1\n            signingConfig signingConfigs.release'
  );
}

const guardBlock = `
// BEGIN RELEASE SIGNING GUARD
gradle.taskGraph.whenReady { taskGraph ->
    def needsReleaseSigning = taskGraph.allTasks.any {
        it.name.toLowerCase().contains("release") &&
        (it.name.startsWith("assemble") || it.name.startsWith("bundle") || it.name.startsWith("package"))
    }
    if (needsReleaseSigning) {
        def rc = android.signingConfigs.release
        if (rc.storeFile == null || !rc.storeFile.exists() || !rc.storePassword || !rc.keyAlias || !rc.keyPassword) {
            throw new GradleException("Release signing credentials missing. Provide android/keystore.properties or ANDROID_KEYSTORE_* environment variables.")
        }
    }
}
// END RELEASE SIGNING GUARD`;

gradle = gradle.replace(/\r?\n\/\/ BEGIN RELEASE SIGNING GUARD[\s\S]*?\/\/ END RELEASE SIGNING GUARD/, '');
gradle = gradle.trimEnd() + '\n' + guardBlock + '\n';

fs.writeFileSync(appGradlePath, gradle);
console.log(`Configured android/app/build.gradle: versionCode=${ver.versionCode}, versionName="${ver.versionName}"`);
