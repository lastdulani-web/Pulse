# Pulse Media Player

Minimal, offline-first music player (PWA). Import your own MP3, FLAC, WAV and M4A files; they are stored on the device in IndexedDB and play with no internet. Lock-screen and notification controls work through the MediaSession API.

Developed by Last Dulani.

(Formerly AfroBox, then DeciBox. The internal storage name is still `afrobox` on purpose, so music already imported stays in the library after the rename.)

## Files

```
Pulse Media Player/
├── index.html              app shell, splash, icon sprite
├── manifest.webmanifest    install info (name, icons, colours)
├── sw.js                   service worker (offline app shell)
├── css/styles.css          onyx + crimson glass styling
├── js/app.js               UI, import, library, queue sheet, settings, theme
├── js/player.js            two-deck playback, queue, shuffle, repeat, MediaSession, call recovery
├── js/db.js                IndexedDB (tracks + audio blobs), reconnects if iPhone drops it
├── js/meta.js              ID3 / FLAC / M4A tag + cover reader, .lrc lyrics
├── js/analyse.js           silence + loudness analysis
├── js/viz.js               visualiser (bars, wave, circle, record, beat)
├── js/sync.js              lyrics sync tool
├── fonts/                  Outfit typeface
├── assets/                 splash logo, wordmark
└── icons/                  app icons (192, 512, maskable, Apple)
```

## Host it (GitHub Pages, free)

A PWA must be served over HTTPS. It will not install by double-clicking index.html.

1. Create a new GitHub repository, e.g. `pulse`.
2. Upload everything inside this folder (index.html at the top level of the repo, not inside a subfolder).
3. Repository Settings → Pages → Source: "Deploy from a branch" → `main` / `(root)` → Save.
4. After a minute your app is live at `https://<your-username>.github.io/pulse/`.

All paths in the app are relative, so it works in a sub-folder like this without changes.

## Install it

- iPhone (Safari): open the link → Share → Add to Home Screen. Use the home-screen icon from then on.
- Android (Chrome): open the link → menu → Install app (or Add to Home screen).
- Desktop (Chrome/Edge): install icon at the right end of the address bar.

Open it once while online so the app shell is cached. After that, turn on airplane mode and check it still opens.

## Add music

Library → Import songs (pick files) or Import folder. On iPhone, tap Browse in the picker to reach "On My iPhone" or iCloud Drive. Imported songs are copies stored inside Pulse Media Player; deleting the original file does not affect them.

## Updating the app

Edit your files, then change `VERSION` in `sw.js` (e.g. from `pulse-v21` to `pulse-v22`) and upload again. Phones fetch the new version on their next launch (close and reopen the app once or twice).


## New in version 1.2

- **Playing now / Up Next:** tap the queue icon next to the song title (or on the mini player). See what's playing, earlier songs and what's next. Drag the ≡ handle to reorder, × to remove, tap a song to jump to it.
- **Song options:** tap ⋯ on any library song for Play next, Add to Up Next or Delete.
- **Light theme:** Settings → Appearance → Theme: Auto, Light or Dark.
- **Two new visualiser styles:** Record (a spinning vinyl with the song's cover as its label; the tonearm lifts when you pause, and it works without the enhanced audio engine) and Beat (a heart-monitor trace that beats with the music).
- **New icons:** cream background, rounded corners for PC. A red set is included in `red-icons/` if you prefer it: copy those four files over the ones in `icons/`.
- **More reliable after phone calls:** storage reconnects, stuck playback recovers.

## New in version 1.1

- **Lyrics:** reads lyrics saved inside MP3, M4A and FLAC files, and synced `.lrc` files. Import an `.lrc` with the song that has the same file name (for example `Artist - Song.mp3` and `Artist - Song.lrc`), or tap Add .lrc file on the lyrics view. On iPhone the file picker may grey out `.lrc` files: use Import folder instead, or the Add .lrc file button.
- **Sync lyrics:** tap Sync on the lyrics view, paste your lyrics, play the song and tap as each line starts. Fine-tune any line, then save it to the song or export an `.lrc` file (named after the song file so it matches when imported).
- **Visualiser:** bars, wave or circle, with colours taken from the album art. Needs the enhanced audio engine.
- **Silence trimming and crossfade:** songs are analysed once (at import, or with Analyse now in Settings). Gapless hand-off always works. Crossfade needs the enhanced audio engine.
- **Volume leveller:** Light, Normal or Strong. Songs that are not analysed yet are levelled live as they play.
- **Enhanced audio engine:** only starts when crossfade, the leveller or the visualiser is used. If playback ever stops when the phone locks, switch it off in Settings, Advanced, and restart the app.

## Good to know

- iPhone volume: Safari does not let web apps change volume, so the slider is hidden there and the hardware buttons are used.
- iPhone storage: install to the Home Screen. Safari can clear data for websites that are not installed and unused for a while; installed apps are treated better. Large collections are limited by the space your browser gives the app.
- iPhone lock screen: iPhone shows 10-second skip buttons for home-screen web apps instead of previous/next. They still work; it's an iPhone limit.
- Metadata: if a file has no tags, the title and artist are taken from the file name ("Artist - Title.mp3").
