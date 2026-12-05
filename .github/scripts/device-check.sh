#!/usr/bin/env bash
# Installs the APK on the emulator, starts a room, and checks the embedded engine answers.
set -u
APK_DIR=android/app/build/outputs/apk/debug
adb logcat -c || true
echo "== install universal APK"
adb install -r "$APK_DIR/app-universal-debug.apk" 2>&1 | tee device-install.txt
grep -q Success device-install.txt || { echo "INSTALL FAILED"; exit 1; }
echo "== install x86_64 split APK (same flow as a phone installing its own split)"
adb install -r "$APK_DIR/app-x86_64-debug.apk" 2>&1 | tee -a device-install.txt
adb shell pm grant app.echolink android.permission.POST_NOTIFICATIONS || true
echo "== launch and start hosting"
adb shell am start -n app.echolink/.MainActivity -a app.echolink.OPEN_HOST
ok=0
for i in $(seq 1 60); do
  sleep 2
  adb forward tcp:7350 tcp:7350 >/dev/null 2>&1
  if curl -sf --max-time 3 http://127.0.0.1:7350/api/info -o device-info.txt; then ok=1; break; fi
done
adb shell dumpsys activity services app.echolink > device-services.txt 2>&1 || true
adb logcat -d -v time > device-logcat.txt || true
grep -E "EchoLinkEngine|EchoLink|AndroidRuntime|FATAL|libnode|linker" device-logcat.txt | tail -80 || true
if [ "$ok" != 1 ]; then echo "ENGINE DID NOT START"; exit 1; fi
echo "== engine info"; cat device-info.txt; echo
curl -sf -o /dev/null -w "host page HTTP %{http_code}\n" http://127.0.0.1:7350/host
curl -sf -o /dev/null -w "app.js HTTP %{http_code}\n" http://127.0.0.1:7350/app.js
adb exec-out screencap -p > device-screen.png || true
echo "DEVICE CHECK PASSED"
