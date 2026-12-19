# Vyla Player

[![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC_BY--NC_4.0-lightgrey.svg)](https://creativecommons.org/licenses/by-nc/4.0/)
[![Platform](https://img.shields.io/badge/Platform-Web%20%2F%20Embedded-blue)](https://vyla.cc)
[![Ecosystem](https://img.shields.io/badge/Ecosystem-Vyla_Entertainment-purple)](https://vyla.cc)
[![GitLab Org](https://img.shields.io/badge/GitLab-vyla--entertainment-orange?logo=gitlab)](https://gitlab.com/vyla-entertainment)

**Vyla Player** is a clean, lightweight HTML5 media player component designed for responsive video playback across mobile, tablet, and desktop viewports. It integrates with Vyla's stream resolvers to provide seamless HLS (`.m3u8`) and MP4 video playback with customizable subtitle rendering and audio controls.

---

## Features

- **Responsive Viewport Support**: Adapts automatically from mobile touchscreens to 4K desktop displays.
- **Adaptive Stream Support**: Native HLS playback via `hls.js` with quality ladder switching (1080p, 720p, 480p, 360p, Auto).
- **Subtitle Engine**: Real-time rendering of `.vtt` and `.srt` tracks with customizable font sizes and sync offset timing.
- **In-Player Source Switching**: Switch between active streaming providers without leaving the player or reloading the window.
- **Keyboard Shortcuts**: Full desktop keyboard navigation for seeking, volume, fullscreen, and closed captions.

---

## URL Parameters &amp; Usage

Vyla Player accepts standardized query parameters for resolving media items via TMDB IDs:

### 1. Playing a Movie
Supply the TMDB movie ID:
```
/?id=155
```

### 2. Playing a TV Episode
Supply the TMDB show ID, season number, and episode number:
```
/?id=1396&season=1&episode=1
```

### 3. Optional Parameters
- `source`: Explicitly designate an upstream provider key (e.g. `&source=vidlink`).
- `sourceOnly`: Resolve and play only one provider key (e.g. `&sourceOnly=vidlink`).
- `autoplay`: Boolean flag to trigger automatic playback on load (e.g. `&autoplay=true`).
- `cnoOnly=1`: Resolve and play only CNO, without trying other providers.

## Running the Node player

Install dependencies and start the player from this directory:

```sh
npm install
npm start
```

The server listens on port `4891` by default and serves the player page and its assets.

The CNO source defaults to `https://cno.to`; set `CNO_BASE_URL` to override its API origin. If CNO is returning
Cloudflare challenge responses to the player host, set `FLARESOLVERR_URL` to an available FlareSolverr endpoint.

---

## Ecosystem Links

- **Documentation &amp; Guides**: [https://vyla.cc](https://vyla.cc)
- **Vyla Home (Desktop)**: [https://gitlab.com/vyla-entertainment/home](https://gitlab.com/vyla-entertainment/home)
- **Vyla Go (Android Mobile)**: [https://gitlab.com/vyla-entertainment/go](https://gitlab.com/vyla-entertainment/go)
- **Vyla TV (Android TV)**: [https://gitlab.com/vyla-entertainment/TV](https://gitlab.com/vyla-entertainment/TV)
- **Vyla SDK**: [https://gitlab.com/vyla-entertainment/sdk](https://gitlab.com/vyla-entertainment/sdk)
- **Official GitLab Organization**: [https://gitlab.com/vyla-entertainment](https://gitlab.com/vyla-entertainment)

---

## License &amp; Copyright

Licensed under the **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** license.

For DMCA and content provider removal requests, please see the [Vyla DMCA Policy](https://vyla.cc/misc/project/DMCA).
