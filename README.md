# EchoLink

Turn every phone on the same Wi-Fi or hotspot into one synchronized speaker system.
One phone is the **Host**. It holds the music, keeps every phone in time, and can make live microphone announcements. **Guests** scan a QR code and listen in their browser, with nothing to install.

## How it works

```
 Host phone                                   Guest phones (any browser)
 ┌───────────────────────────────┐            ┌──────────────────────────┐
 │ EchoLink Engine (Node.js)     │◀──Wi-Fi───▶│ EchoLink web app         │
 │  • serves the web app         │  HTTP: audio files (range requests)   │
 │  • room state, queue, devices │  WS:   clock sync, transport, devices │
 │  • relays live mic audio      │  WS binary: 20 ms PCM mic frames      │
 │ Host screen (browser, /host)  │            │  • Web Audio scheduler   │
 └───────────────────────────────┘            └──────────────────────────┘
```

**Synchronized playback.** Each phone downloads the track once over the LAN, decodes it, and starts it with
sample-accurate Web Audio scheduling at a moment the host chooses (`startAtServer`). Clocks are aligned with
NTP-style pings that keep the lowest-latency samples. `AudioContext.getOutputTimestamp()` maps each phone's audio
clock to the host clock, including its own output latency. A drift loop runs every second. Small errors
(5–45 ms) are corrected by changing playback speed by up to ±0.3%, which you can't hear. Larger errors trigger a
reschedule. Before each track the host waits until every phone has it buffered (or 6 s at most), so all phones
start together. The next track is prefetched.

**Live announcements.** The host's mic (with echo cancellation and noise suppression) is captured by an
AudioWorklet, filtered to prevent aliasing, resampled to 16 kHz (Free) or 48 kHz (Premium), and sent as 20 ms
PCM16 frames. Guests play them through an adaptive jitter buffer (60–250 ms). Music ducks on every phone and a
short chime plays first. Mouth-to-speaker delay on a normal home network is about 100–180 ms. Congested phones drop frames
instead of falling behind.

**Automatic reconnection.** Guests keep a stable device ID. If Wi-Fi drops, the screen sleeps or the engine
restarts, the app reconnects with backoff (0.4 s up to 8 s). It also reconnects immediately when the network or
screen comes back, and a watchdog catches sockets that died silently. On rejoin it resumes at the right spot
in the current song. The room (queue, settings, license, device names) is saved to disk.

## Run it

### Android app (APK)
`android/` contains a native Android app that runs the engine inside the app, with no Termux needed.
GitHub builds the APK for you (`.github/workflows/android-apk.yml`). See **android/README.md**.

### Host on Android with Termux
1. Install **Termux** from F-Droid.
2. Copy this folder to the phone (or `git clone` it in Termux), then run:
   ```
   bash scripts/termux-start.sh
   ```
   The first run installs Node.js. The terminal prints the join link and a QR code.
3. Turn on Wi-Fi or the phone's **hotspot**. Open **http://localhost:7350/host** in Chrome on the same phone.
4. Tap **Start room**, add songs under **Music**, then tap **Invite** and let guests scan the code.

The host screen must be opened at `localhost` on the host phone. Browsers only allow the microphone on
`localhost` or HTTPS, and host controls are locked to that device.

### Host on a laptop
```
node dist/echolink.mjs          # needs Node 18+, no npm install required
```
Open `http://localhost:7350/host` on the laptop. Phones join with the QR code.

### Options
```
--port 7350      --data ~/.echolink      --ip 192.168.43.1 (if auto-detect picks the wrong network)
--license ELK1…  --ad-endpoint https://… --quiet
```

### iPhone as the host
iOS can't run the engine, because no Node.js runtime is allowed. iPhones work fully as **guests**. To host with an
iPhone in the group, run the engine on an Android phone or a laptop.

## Free vs Premium

| | Free | Premium |
|---|---|---|
| Guests | 3 | 24 |
| Announcement quality | 16 kHz | 48 kHz |
| Ads | Only when music is stopped or paused | None |

**Ads never appear while music is playing or starting, or during a live announcement.** One function,
`canShowAds()` in `src/client/core/ads.ts`, decides this. It runs on every render and again after every ad loads,
and it is unit-tested and covered by the browser test. With no `--ad-endpoint`, built-in "house" promotions are shown
(offline-friendly). With one, the app fetches `{id,title,body,cta,clickUrl,imageUrl?,impressionUrl?}` JSON
from your ad server when the phone has internet, and falls back to house ads otherwise.

**Licenses** are Ed25519-signed keys that the engine checks fully offline:
```
npm run license:keygen               # once: new key pair → paste public key into src/server/license.ts
node tools/issue-license.mjs "Name" [days]
```
The repo includes a **development** key in `keys/`. Generate your own before selling, and never ship
`keys/license-private.pem`. Set `PREMIUM_PURCHASE_URL` in `src/client/ui/sheets.tsx` to your checkout page.

## Develop
```
npm install
npm run build        # dist/echolink.mjs + dist/public/
npm run dev          # rebuild on change
npm run typecheck
npm test             # unit + integration (node:test)
npm run test:e2e     # Chromium: host + 2 guests, fake mic, screenshots in tests/e2e/shots/
```

```
src/shared/   protocol.ts (messages, mic frame codec), qr.ts (QR encoder)
src/server/   room.ts (state machine), app.ts (HTTP/WS), library.ts, license.ts, net.ts, index.ts (CLI)
src/client/   core/ (connection, clockSync, player, mic, ads, session)  ui/ (React screens)
```

## Tips for the best sync
- Keep guest screens on. Browsers may pause audio in the background, especially on iOS.
- Bluetooth adds 150–250 ms. Guests can fix that under **Sync settings → latency adjustment**.
- A phone hotspot with 5 GHz enabled gives the most stable timing.
