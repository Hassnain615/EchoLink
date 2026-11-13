# EchoLink for Android (APK)

The APK runs the EchoLink engine **inside the app**, so hosting doesn't need Termux. A foreground service keeps the
room running with the screen off, and the same web app is shown in a WebView. Guests can use the APK or
just a browser.

```
APK
├── MainActivity     WebView: launcher → host screen (localhost) or a host's room; mic + file picker + keep-screen-on
├── EngineService    foreground service: runs Node.js (nodejs-mobile) with dist/echolink.mjs, wake + Wi-Fi locks,
│                    writes this phone's Wi-Fi/hotspot IPs for the QR link
└── native-lib.cpp   JNI → node::Start(), engine logs → logcat (adb logcat -s EchoLinkEngine)
```

## Option A: let GitHub build it (no Android tools needed)

1. Create a GitHub repository and push this whole project to it.
2. Open the repo's **Actions** tab. The **Build Android APK** workflow runs on every push, or you can start it with **Run workflow**.
3. When it finishes (about 10 minutes), open the run and download **EchoLink-APK** under *Artifacts*. Unzip it to get `EchoLink-1.0.N.apk`.
4. Copy the APK to your phone, open it, and allow "Install unknown apps" when Android asks.

Push a tag like `v1.0.0` and the APK is also attached to a GitHub Release.

## Option B: build on your computer

You need Node 18+, JDK 17 and Android Studio (or the Android SDK command-line tools with NDK 27.2 and CMake 3.22).

```
npm install
npm run build                     # engine + web app → dist/
node tools/fetch-libnode.mjs      # downloads the Node.js runtime for Android (~60 MB)
cd android
./gradlew assembleDebug           # Windows: gradlew.bat assembleDebug
```
The APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. You can also open the `android/` folder
in Android Studio and press Run.

## Release signing (for the Play Store or public downloads)
The workflow builds a **debug-signed** APK, which is fine for installing on your own phones. For a signed release:
```
keytool -genkeypair -v -keystore echolink.jks -alias echolink -keyalg RSA -keysize 2048 -validity 10000
export ECHOLINK_KEYSTORE=$PWD/echolink.jks ECHOLINK_KEYSTORE_PASSWORD=… ECHOLINK_KEY_ALIAS=echolink ECHOLINK_KEY_PASSWORD=…
./gradlew assembleRelease
```

## Notes
- **App size:** about 30–40 MB per CPU type, mostly the Node.js runtime. For the Play Store, build an App Bundle
  (`./gradlew bundleRelease`) so each phone downloads only its own CPU type.
- **Stop room** in the notification closes the app completely. The embedded Node.js runtime can only start once per app launch.
- **Microphone:** Android asks the first time you press Talk. Only the host screen can use it.
- **Requirements:** Android 7.0 or newer (minSdk 24). The 16 KB page-size build of Node is used when available, which newer Android 15+ devices require.
