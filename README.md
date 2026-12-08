# Snore Log

A phone web app that listens overnight for snoring and gives a morning report with audio clips.
Live at **https://snore.dibberlab.me** (static site, served from `site/`).

## Using it

1. Open the site on your phone (Safari on iPhone, Chrome on Android). On iPhone, Share → Add to Home Screen for a full-screen app.
2. Optional: **Check the microphone**. Put the phone where it'll sleep, fake a few snores a few seconds apart, and watch it count them.
3. Pick a start delay (so falling asleep doesn't count), an optional auto-stop time, and a sensitivity. Tap **Start the night**.
4. Leave the page open and the phone plugged in. The screen stays on but nearly black (Wake Lock), with a dim clock that shifts a little to avoid burn-in.
5. In the morning, **hold to stop**. You get the report: total snoring time, % of the night, number of snores and bouts, the loudest, a timeline, and playable/shareable clips.

## Privacy

Everything happens in the browser. Audio and reports are stored in IndexedDB on the phone and never uploaded. The server only serves static files. Clips older than the "keep clips for" setting (default 14 nights) are deleted automatically. Report numbers are kept.

## How detection works (`site/detector.js`)

- Room noise floor = 20th percentile of the last 60 s of 50 ms block levels, so a fan or AC just raises the floor.
- A *sound* is a run of blocks louder than floor + sensitivity (Low 14 / Medium 10 / High 7 dB).
- A sound is *snore-like* if it lasts 0.3–4 s and at least 45% of its energy is below ~450 Hz (after a 60 Hz high-pass).
- Subtracting the background before checking how low-pitched a sound is means steady noise doesn't hide snores (see below).
- *Snoring* means rhythm: an episode starts when 3 snore-like sounds come 1.8–10 s apart, and ends after 10 s without one. Single thumps, coughs and talking don't count.
- One clip per episode (up to 14 s of pre-roll, max 25 s), plus a new clip every 15 min during long episodes. Max 20 clips a night; the quietest go first. Clips are 16 kHz mono WAV, volume-normalized.

### Noise machines

Detection happens in the snore band (60–450 Hz), with each band's background measured separately and subtracted. Results from the tests, where "dB vs snores" is how much louder the machine is than a snore at the phone:

| Machine | Medium | High |
|---|---|---|
| White noise (hiss) | fine at +9 dB and beyond | fine |
| Pink noise | fine to −3 dB | fine to 0 dB |
| Brown / fan-like rumble | fine to −3 dB | fine to +3 dB |

None of these produced false snores from the machine, talking or thumps. A phone near your head with the machine across the bed usually hears the snores well above the machine. The mic check warns when it hears loud steady noise. Clips go through a 2.5 kHz low-pass so the hiss doesn't drown the snore.

The thresholds come from synthetic tests (`npm test`). They will probably need tuning against real nights. The constants at the top of `detector.js` are the places to change.

## Limits on phones

- The page has to stay open in the foreground with the screen on. If the phone locks or you switch apps, the browser pauses the mic. The report shows any pauses as shaded gaps. Without Wake Lock support (iOS < 16.4), set Auto-Lock to Never.
- A phone call, or another app playing audio, takes the mic. The night screen then asks you to tap to carry on.
- If the tab is closed mid-night, the data saved up to then (saved every 30 s) is kept and marked as cut short.

## Files

| Path | What |
|---|---|
| `site/index.html` | Markup and styles for all views (home, night screen, report) |
| `site/app.js` | Mic capture, clip recording, IndexedDB storage, reports, history |
| `site/detector.js` | Snore detector (pure JS, also runs in Node) |
| `site/capture-worklet.js` | AudioWorklet that forwards mic audio in 2048-sample chunks |
| `site/manifest.webmanifest`, icons | Add-to-Home-Screen support |
| `test/detector.test.js` | Synthetic-audio tests: `npm test` (no dependencies) |

No build step. Merging to `main` deploys (DibberLab `templates/deploy.yml`).
