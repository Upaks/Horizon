# Horizon

A calm motorcycle dash that runs in the browser. Full-screen map, a huge speed number, voice navigation, hazard warnings, weather, music that follows your speed, and a ride log. It installs to the home screen like an app, works with weak or no signal once your maps are saved, and uses only free, open data. No account, no server, no ads.

**Live app: https://horizon-1ea7.onrender.com**

Built for personal, non-commercial use. Android is the main target; iPhone should work but has not been tested.

## What it does

- **Ride screen.** Heading-up tilted map, large speed number, speed-aware zoom, free-look with a Recenter button, compass and GPS status.
- **Navigation.** Search a place, preview the route, then ride with a turn card and spoken directions. Off-route rerouting. Resume a trip after closing the app.
- **Speed limits and hazards.** Current limit sign and "ease off" warnings, plus alerts for speed cameras, red-light cameras, crossings, bumps, roundabouts and fuel stations, taken from OpenStreetMap. Coverage depends on what mappers have recorded in your area, so a dash (–) means no limit is recorded for that road.
- **Offline.** The app and the map tiles you have viewed are cached. "Save area here" and "Save route" download maps on purpose so they draw with no signal.
- **Weather.** Current conditions, sunrise and sunset, crosswind alerts, rain-start alert, optional rain radar, and a parked screen that appears after you have been stopped for a while.
- **Music by speed.** Add songs from your phone (stored on the device, nothing streams). They play in three speed bands: under 50, 50 to 90, and 90+. Choose how it behaves when your speed changes: switch now, smart, or finish the song.
- **Rides and fuel.** Rides are logged automatically. Each recap shows a street map of the route you rode, coloured by speed, with distance, moving time, average and top speed. A fuel reminder estimates your range from tank size and economy (km per litre).
- **Themes.** Midnight, Paper and Dusk, or Auto (switches by sunset at your location).

## Data and services (all free, no keys)

| Purpose | Service |
|---|---|
| Map tiles and style | [OpenFreeMap](https://openfreemap.org), data © OpenStreetMap contributors |
| Map rendering | [MapLibre GL JS](https://maplibre.org) (vendored in `vendor/`) |
| Place search | [Photon](https://photon.komoot.io) |
| Routing | [OSRM](https://project-osrm.org) public demo server |
| Speed limits and hazards | [Overpass API](https://overpass-api.de) (OpenStreetMap) |
| Weather | [Open-Meteo](https://open-meteo.com) |
| Rain radar | [RainViewer](https://www.rainviewer.com/api.html) |

These are shared community services with fair-use limits. The OSRM demo server in particular is not meant for heavy use. If you ever outgrow it, run your own router or switch providers.

## Privacy

Your position stays on your device. It is only sent, rounded, to the services above when needed (for example to fetch weather for your area or a route). Rides, songs, fuel settings and saved maps are stored in your browser on the phone. There is no analytics and no login.

## Run it locally

There is no build step. It is plain HTML, CSS and JavaScript, so any static file server works:

```
npx serve .
```

Open the address it prints. Location only works on `localhost` or over HTTPS.

On a laptop, GPS usually comes from Wi-Fi and can wobble, so the app includes a simulator.

### Simulator (for testing without riding)

Add these to the address:

| Option | Meaning |
|---|---|
| `?sim=1` | Simulate a ride instead of using GPS |
| `&autostart=1` | Skip the Start button |
| `&at=lat,lon` | Start position (default: Imus, Cavite, Philippines) |
| `&speed=72` | Hold a fixed speed in km/h (otherwise it varies) |
| `&limit=60` | Pretend the road limit is 60 km/h |
| `&theme=paper` | `midnight`, `paper` or `dusk` |
| `&debug=1` | Show map debug text |

Example: `http://localhost:3000/?sim=1&autostart=1&speed=90&limit=60&at=-33.8688,151.2093`

When you start navigation in sim mode, the simulated rider follows the route.

## Deploy (Render, free Static Site)

1. New, then **Static Site**, connected to this repository.
2. **Build Command:** leave empty.
3. **Publish Directory:** `.` (a single dot, the folder itself, not a file name).
4. **Root Directory:** leave empty.

Any static host works the same way (GitHub Pages, Netlify, Cloudflare Pages).

If you add or rename app files, add them to `SHELL_FILES` in `sw.js` and bump the `SHELL` cache name so installed copies refresh.

## Install on your phone

Open the live app at https://horizon-1ea7.onrender.com, then:

- **Android (Chrome):** open the site, then menu, **Install app** or **Add to Home screen**.
- **iPhone (Safari):** Share, then **Add to Home Screen**.

Allow precise location when asked. For best results, keep the screen on while riding (the app asks the phone to), and save your usual routes while you have signal.

## Project layout

```
index.html              page markup
css/style.css           themes and layout
js/app.js               core: map, GPS, speed, themes, menu
js/voice.js             spoken alerts and chimes
js/nav.js               search, routing, turn card, rerouting
js/hazards.js           speed limits and hazard warnings
js/weather.js           weather, parked screen, rain radar, trip meter
js/music.js             music by speed (songs kept in IndexedDB)
js/rides.js             ride log, street-map recap, fuel reminder
js/offline.js           service worker setup, map downloader, install button
sw.js                   service worker (app + map caching)
manifest.webmanifest    install details
icons/                  app icons
vendor/                 MapLibre GL JS (kept in the repo on purpose)
```

## Architecture

Horizon is a **static, client-only app**. There is no backend and no build step. The server only hands out files; everything else runs in the browser on the phone and talks directly to the free services listed above.

```mermaid
flowchart LR
  subgraph Phone["Your phone (browser / installed app)"]
    UI["index.html + css/style.css"]
    JS["js/*.js modules<br/>shared Horizon object"]
    SW["Service worker (sw.js)"]
    LS[("localStorage<br/>settings, trip, fuel,<br/>active route, ride in progress")]
    IDB[("IndexedDB<br/>songs, finished rides")]
    CS[("Cache Storage<br/>app files, map tiles,<br/>hazard data")]
    GPS["GPS (Geolocation API)"]
  end
  Host["Static host (Render)"]
  Ext["Free services<br/>OpenFreeMap, OSRM, Photon,<br/>Overpass, Open-Meteo, RainViewer"]

  GPS --> JS
  UI <--> JS
  JS <--> LS
  JS <--> IDB
  JS -->|fetch| SW
  SW <--> CS
  SW -->|network| Ext
  SW -->|app files| Host
```

### How the modules fit together

All scripts are plain files loaded in order from `index.html`. They share one global object, `window.Horizon`, which holds the state (position, speed, heading), a small set of helpers (storage, speech, toasts, map access), and an **event bus** (`on` / `emit`). Modules do not import each other; they react to events.

| Event | Sent when | Used by |
|---|---|---|
| `fix` | a new GPS position arrives (after filtering) | navigation, hazards, weather, music, rides |
| `start` | the rider taps Start (unlocks audio and speech) | voice, navigation, music, weather |
| `alert` | overspeed level changes | voice |
| `mute` | the voice button is toggled | voice |
| `say` | the app is about to speak | music (lowers volume while it talks) |
| `follow` | free-look turns on or off | Recenter button |
| `style` / `recolor` | the map style loads or the theme changes | navigation, hazards, weather |
| `net` | online or offline status changes | weather, offline badge |
| `navend` | a navigated trip ends | rides |

`js/app.js` loads first. It owns the map, GPS handling, themes and the menu, and it creates `Horizon`. The other modules attach features to it:

```
app.js ─┬─ voice.js     speech + chimes, reacts to alert / say
        ├─ nav.js       search, OSRM route, turn card, reroute, resume
        ├─ hazards.js   Overpass cells -> speed limit + hazard banner + map dots
        ├─ weather.js   Open-Meteo, parked screen, radar, trip meter
        ├─ music.js     songs in IndexedDB, speed bands, two-deck crossfade
        ├─ rides.js     ride log, street-map recap, fuel reminder
        └─ offline.js   service worker setup, tile downloader, install button
```

### From GPS to the screen

1. The browser gives a position. `app.js` filters it: tiny speeds under 4 km/h count as zero, and when a device reports no speed (laptops) small position jitter is ignored. It then updates `Horizon.state` and sends `fix`.
2. The camera follows with a heading-up, tilted view and a zoom that pulls out as you go faster.
3. Each module reacts to `fix`: navigation measures progress along the route, hazards match the road you are on to a speed limit and warn about what is ahead, music picks a speed band, rides records a point about every 30 m.

### Map and data

- The map is **MapLibre GL** drawing OpenFreeMap vector tiles. The base style is recoloured in JavaScript to match the chosen theme, so there is one map style and three looks.
- Speed limits and hazards come from **Overpass**, requested in small 0.025° cells, parsed into drivable roads and hazard points, and cached so they work offline. Several Overpass mirrors are tried in turn.
- Routes come from the public **OSRM** server. The route, steps and destination are saved locally so a trip can be resumed with no signal.

### Offline strategy (service worker)

| What | Strategy | Cache |
|---|---|---|
| App files (HTML, CSS, JS) | network first, cached copy if offline | `hz-shell-vN` |
| Map style and tile metadata | network first with a short timeout, then cache | `hz-meta` |
| Map tiles, fonts, sprites | cache first | `hz-runtime` (newest 2,500 kept) |
| Areas and routes you saved on purpose | cache first, never trimmed | `hz-saved` |
| Hazard and speed-limit cells | stored by the app | `hz-data` |

Network-first for the app files means a new deploy shows up as soon as you are online. Bump `SHELL` in `sw.js` when you add or rename files.

### Where data lives

| Data | Stored in |
|---|---|
| Theme, mute, music mode, fuel settings, trip meter | localStorage |
| Active route (for resume), ride in progress, last weather | localStorage |
| Songs (files and details) | IndexedDB `horizon-music` |
| Finished rides (route points with time and speed) | IndexedDB `horizon-rides` |
| App files, map tiles, hazard data | Cache Storage |

Nothing leaves the phone except requests to the public services, so there is nothing to host, secure or pay for beyond static files.

### Design choices

- **No framework, no build.** Keeps it easy to read, easy to host anywhere, and fast to load on a phone.
- **One shared object plus events** instead of imports, so each feature stays in its own file and can be removed without touching the others.
- **Cache early, assume bad signal.** Every network feature has a stored fallback and shows when its data was last updated.
- **Vendored MapLibre.** Version 5 is kept in `vendor/` so the app does not depend on a CDN and works offline from the first load.

## Good to know

- **Fuel range is an estimate.** The app cannot read your real tank. It counts distance since you last tapped "Just filled up". Keep a reserve.
- **Hazards and limits depend on OpenStreetMap.** They are only as complete as the map data near you.
- **Do not interact with the phone while riding.** Set up routes and music before you go. The app is built around voice and big buttons for this reason.
- Browsers can clear site storage when a phone runs very low on space. Saved maps and rides live there.

## License

No license has been chosen yet. Until one is added, all rights are reserved by the author. MapLibre GL JS (in `vendor/`) is under its own BSD-3-Clause license, and map data is © OpenStreetMap contributors under the ODbL.
