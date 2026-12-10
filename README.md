# IG Downloader Pro — Instagram Media Downloader

A fast, zero-dependency Chrome Manifest V3 extension for downloading **original-resolution photos**, **MP4 videos**, **Reels**, **Stories**, **Highlights**, and **carousel posts** from Instagram — individually or in bulk across full profiles and **Saved Collections**.

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-38bdf8?style=flat-square)
![Languages](https://img.shields.io/badge/Languages-English%20%7C%20T%C3%BCrk%C3%A7e-10b981?style=flat-square)
![License](https://img.shields.io/badge/License-GPLv3-818cf8?style=flat-square)
[![Website](https://img.shields.io/badge/Website-bulentbt5.github.io-e1306c?style=flat-square)](https://bulentbt5.github.io/)
[![Downloads](https://img.shields.io/github/downloads/BulentBt5/IG-Downloader-Pro/total?style=flat-square&color=f59e0b&label=Downloads)](https://github.com/BulentBt5/IG-Downloader-Pro/releases)

---

## Features

- **1-Click Single & Carousel Downloads:** Download photos, videos, and multi-item carousels directly from the Instagram feed, post modals, profile grids, Reels, Stories, and Highlights.
- **Background Bulk Downloads:** Download entire profiles or Saved Collections in the background — even while switching tabs or minimizing Chrome, with queue support for multiple profiles.
- **No Duplicates:** Tracks downloaded posts locally per profile and automatically skips already-downloaded items. Supports checkpoint resume so you can pause and continue right where you left off.
- **Clean Automatic Folders:** Organizes downloaded media cleanly into username and collection subfolders.
- **Direct Folder Write (Zero Extension Conflict):** Optional File System Access API mode writes directly to any chosen folder (including `D:\` or external drives) without cluttering Chrome's download history or conflicting with other downloader extensions.
- **Smart Pause, Resume & Cancel Controls:** Floating controls and live status indicator let you pause, resume, or cancel bulk downloads at any time.
- **Live Side Panel & Settings:** Monitor downloads and recent files in Chrome's native Side Panel, customize download modes and speed profiles, inspect diagnostics, and back up/restore your history via JSON.
- **Automatic Language & Update Alerts:** Supports **English** and **Türkçe** (auto-detecting browser language or manually selectable in Settings) and notifies GitHub users whenever a new release is published.
- **100% Local & Private:** Zero external servers, zero tracking, zero ads — everything runs locally in your browser. See [PRIVACY.md](PRIVACY.md).

---

## Screenshots

### Profile Grid Hover & Live Side Panel (Dark Theme)
![IG Downloader Pro Side Panel & Grid](docs/screenshots/01-sidepanel-grid-dark.png)

### Settings & Direct Folder Write (Dark Theme)
![IG Downloader Pro Settings Dark](docs/screenshots/02-settings-dark.png)

### Settings & Multi-Language Support (Light Theme)
![IG Downloader Pro Settings Light](docs/screenshots/03-settings-light.png)

---

## Installation

### Option 1: Chrome Web Store
*(Coming soon — link will be added once approved on the Chrome Web Store.)*

### Option 2: Manual / GitHub Release

1. Go to the [**Releases**](https://github.com/BulentBt5/IG-Downloader-Pro/releases/latest) page and download the latest `IG-Downloader-Pro-v*.zip` archive.
2. Extract the ZIP file to a permanent folder on your computer.
3. Open Chrome (or Edge / Brave / Opera) and navigate to `chrome://extensions`.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
6. Open [instagram.com](https://www.instagram.com) (or refresh open Instagram tabs) — download buttons will appear automatically on posts, profile grids, Reels, and Stories.

---

## Direct Folder Write & Folder Permissions

If you have other downloader extensions installed that conflict with Chrome's download naming, or if you want to save directly to a custom drive (e.g. `D:\IGDownloads`), enable **Direct Folder Write** in **Settings**:

1. **Choose Target Folder:** Select Direct Folder Write in Settings and pick any folder or drive.
2. **Make Permission Permanent:** When Chrome prompts for folder access, choose **"Allow on every visit"** so IG Downloader Pro retains write access across browser restarts.
3. **Automatic Safety:** If the target folder becomes unavailable or permission expires, downloads pause safely and notify you so files are never written to the wrong location.

---

## Development & Verification

IG Downloader Pro has **zero build steps** and zero runtime npm dependencies. To syntax-check all scripts:

```bash
node -e "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8'))"
node --check background.js
node --check content.js
node --check inject.js
node --check popup.js
node --check settings.js
node --check debug.js
node --check offscreen.js
```

---

## Support & Links

IG Downloader Pro is free and open-source. Explore more projects on [bulentbt5.github.io](https://bulentbt5.github.io/) or support ongoing development:

<p>
  <a href="https://buymeacoffee.com/bulentbengi" target="_blank">
    <img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=000000" alt="Buy Me a Coffee" />
  </a>
</p>

---

## Disclaimer

IG Downloader Pro is an independent, local-first browser extension and is not affiliated with or endorsed by Instagram or Meta Platforms, Inc. All media processing, deduplication, and backups happen strictly locally in your browser. Please respect content creators' rights and platform terms of service.
