# Test Cover to Cover on your Android phone

Two ways. Route A needs no installs on your computer. Route B needs Android Studio.

## Route A: free cloud build (easiest)
1. Make a free account at github.com and create a new **private** repository named `cover-to-cover`.
2. Upload everything in this folder to it (drag the files onto the repo page, or use "Add file > Upload files").
   Make sure the `.github` folder goes up too. If your computer hides it, turn on "show hidden files".
3. Open the repo's **Actions** tab, choose **Build Android test APK**, press **Run workflow**.
4. Wait about 5 to 10 minutes. Open the finished run and download **cover-to-cover-test-apk** (a zip with `app-debug.apk`).
5. Send `app-debug.apk` to your phone (Google Drive, WhatsApp "document", email, or a USB cable).
6. On the phone, tap the file. Android will ask to allow "install unknown apps" for that app. Allow it, then Install.
7. Open Cover to Cover, add a reminder for 2 minutes ahead, allow notifications, and close the app.

## Route B: Android Studio and a cable
1. Install Node.js (LTS) and Android Studio.
2. On the phone: Settings > About phone > tap Build number 7 times, then Settings > Developer options > turn on USB debugging.
3. In this folder run: `npm install`, then `npx cap add android`, then `npx capacitor-assets generate --android`.
4. Open `android/app/src/main/AndroidManifest.xml` and, just above the `<application` line, add:
   `<uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>`
   `<uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM"/>`
   `<uses-permission android:name="android.permission.USE_EXACT_ALARM"/>`
5. Run `npx cap sync android`, then `npx cap run android` and pick your phone.

## What to check on the phone
- Reminder 2 minutes ahead with the app closed: does it ring with your normal notification sound?
- Alarm with the screen locked: does it wake the phone?
- Add a PDF and a text file from Downloads. Open each. (PDFs need internet the first time.)
- Add a unit (for example Pharmacology), tap Pick files, select several files from Downloads at once, and check they land in the right units.
- Close a PDF halfway, reopen it, and check it returns to where you stopped.
- Read a file for 15 minutes: does the count go up?
- Rotate the phone and swipe the unit cards.
Write down anything that fails and send it to me.

## Good to know
- This is a **debug** build for testing. The Play Store needs a signed release build (README, Android section).
- On Android 14 and newer, exact alarms can be switched off in Settings > Apps > Cover to Cover > Alarms and reminders.
  If an alarm is late, check that switch.
- `USE_EXACT_ALARM` is for testing. Google Play only allows it for alarm and calendar style apps, so we will decide before publishing.
- The app id `com.callifae.covertocover` is permanent once you publish. Change it in `capacitor.config.json`
  and `package.json` now if you want a different one.
