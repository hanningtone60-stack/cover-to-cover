# Editing Cover to Cover and building the apps

## Where the code lives
Everything is in one file: `www/index.html` (styles at the top, the page in the middle, the logic at the bottom
inside `<script>`). Android, iPhone, Windows and Mac all use this same file.

## Tools to install (all free)
| Tool | Used for |
|---|---|
| **Visual Studio Code** (code.visualstudio.com) | Editing the code. Add the extensions "Live Server" (preview in the browser) and "Prettier" (tidy formatting). |
| **Google Chrome** | Testing. Open `www/index.html`, press F12 to see errors in the Console. |
| **Node.js (LTS)** | Runs the build commands (`npm`, `npx`). |
| **Git + GitHub** | Backups and version history. Keep the repository **private**. |
| **Android Studio** | Building, signing and testing the Android app, phone emulator. |
| **Xcode** (Mac only) | Building and testing the iPhone app. |

## Daily editing loop
1. Open the folder in VS Code. Edit `www/index.html`. Save.
2. Right-click the file > Open with Live Server (or open it in Chrome). Check the change. F12 shows errors.
3. When happy, update the phone apps: `npx cap sync` (copies your file into the Android and iPhone projects).
4. Rebuild (see below) and test on a real phone.
5. Commit to Git: "Add notes tab" style messages. This is your undo button.

Tips: change one thing at a time, and test after each change. Your data lives in the browser storage of the
file's address, so keep a backup (Settings > Show backup) before big changes.

## Android: making the APK
- **Test APK, no installs:** push the folder to a private GitHub repository, open Actions > "Build Android test APK" >
  Run workflow, download `app-debug.apk`, send it to your phone and install it. (See `ANDROID-TEST.md`.)
- **Test APK with Android Studio:** `npm install`, `npx cap add android`, `npx capacitor-assets generate --android`,
  add the three permissions from `ANDROID-TEST.md`, `npx cap sync android`, then `npx cap open android`.
  In Android Studio: Build > Build Bundle(s) / APK(s) > Build APK(s).
- **Play Store release (an AAB, not an APK):**
  1. Build > Generate Signed App Bundle > Android App Bundle.
  2. Create a keystore (a file with your signing key). **Back it up in two places and never lose the passwords.**
     Without it you can never update your app.
  3. Upload the `.aab` in Google Play Console (account needed), fill in the store listing, privacy policy and data safety form.
  4. New personal accounts must run a closed test with testers before going public. Check the Console for the numbers.

## iPhone and iPad
You need a Mac with Xcode and an Apple Developer account (paid, yearly). There is no way around both for the App Store.
1. `npm install`, `npx cap add ios`, `npx capacitor-assets generate --ios`, `npx cap sync ios`, `npx cap open ios`.
2. In Xcode: select the project > Signing & Capabilities > pick your Team. Plug in your iPhone and press Run
   (a free Apple ID can test on your own phone for 7 days).
3. Test with friends through **TestFlight**: Product > Archive > Distribute App > App Store Connect, then invite testers.
4. Release: submit the same build for review in App Store Connect.
No Mac? Rent a cloud Mac or use a build service such as Codemagic. You still need the Apple Developer account.

## Windows and Mac desktop
`npm run pc` runs it. `npm run pc:build` makes an installer in `dist/` (Windows `.exe` on Windows, `.dmg` on a Mac).

## When the file gets big
Ask Claude to split `index.html` into `index.html`, `styles.css` and `app.js`. It is easier to edit, and it lets you
scramble (obfuscate) the logic before release to make copying harder.

## Before each store release
- Raise the version number (`package.json` and the Android/iOS version fields).
- Test notifications, files and reading memory on a real phone.
- Keep `store/PRIVACY-POLICY.md` online at a public address and up to date.
