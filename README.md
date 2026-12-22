# Cover to Cover: build for Android, iOS, Windows and Mac

Start with **ANDROID-TEST.md** to get a test copy on your phone.

One codebase (`www/index.html`) becomes four apps.

| Target | Tool | Needs |
|---|---|---|
| Android (Play Store) | Capacitor + Android Studio | Windows, Mac or Linux |
| iPhone/iPad (App Store) | Capacitor + Xcode | A Mac (or a cloud Mac service) |
| Windows PC | Electron | Windows for the cleanest build |
| Mac | Electron | A Mac |

## One-time setup
1. Install Node.js (LTS), then in this folder run: `npm install`
2. Put your 1024x1024 icon at `resources/icon.png` (and `resources/splash.png`, 2732x2732, optional).

## Windows / Mac desktop app
- Try it: `npm run pc`
- Make the installer: `npm run pc:build` (creates `.exe` / `.dmg` in `dist/`)
- Windows will warn "unknown publisher" until you buy a code-signing certificate.

## Android
1. `npx cap add android`
2. `npm run icons` then `npx cap sync`
3. `npm run android` opens Android Studio. Run on a phone to test.
4. Build > Generate Signed Bundle (AAB). Keep the keystore file and passwords safe forever.
   If you lose it you cannot update your app.
5. Upload the AAB in Google Play Console.

## iPhone and iPad
1. `npx cap add ios`
2. `npm run icons` then `npx cap sync`
3. `npm run ios` opens Xcode. Set your Team (Apple Developer account), then Product > Archive > Distribute.
4. Create the app in App Store Connect and submit for review.

## Before you publish: test these on a real phone
- Add a reminder for 2 minutes ahead, close the app, confirm the notification rings.
- Add an alarm, lock the phone, confirm it rings.
- Add a file, read for 15 minutes, confirm the count goes up.
- The reminder code that talks to Android and iOS (`syncNative` in `www/index.html`) was written
  but has not been run on a device yet. Expect to adjust it.

## Accounts and costs (check current prices)
- Google Play Console: one-time fee. New personal accounts must run a closed test with a group of
  testers for a set number of days before going public. Check the Console for the current numbers.
- Apple Developer Program: yearly fee.
- Both stores need: the privacy policy at a public web address (`store/PRIVACY-POLICY.md`, host it
  on a free page such as GitHub Pages), screenshots, a description, and an age rating.
- Apple can reject apps that only wrap a website. Your app works offline, reads local files and
  sends notifications, which helps. Mention these in the review notes.

## Protecting your work (what is realistic)
No app can be made impossible to copy. Anyone can read code that runs on their own device. What
actually protects you:
- **Publish under your own accounts and name.** Store listings, your developer account and your
  app name are yours. Copycats can be reported and removed.
- **Ship builds, not the source.** Never post `index.html` publicly. Store apps are compiled packages.
- **Obfuscate before release.** This scrambles the code so it is harder to read. It slows copying down, it does not stop it. Ask me to split the script into its own file and add this step.
- **Sign your releases.** Signing proves a build is yours. A modified copy cannot carry your signature.
- **Register the name as a trademark** where you sell, and keep this `LICENSE`.
- **Keep anything valuable on a server you control** if you ever add paid features or shared content.
