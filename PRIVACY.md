# Privacy Policy — IG Downloader Pro

**Last Updated:** December 10, 2026

IG Downloader Pro ("the Extension") is a strictly local-first browser extension designed to help you download and organize photos, videos, Reels, Stories, Highlights, and carousel posts from Instagram. Your privacy is fundamental to how IG Downloader Pro is built.

## 1. Data Collection
**IG Downloader Pro does NOT collect, transmit, sell, or share any personal data, browsing history, credentials, cookies, or downloaded media with the developer or any third-party servers.**

## 2. Local Storage Only
All data used by IG Downloader Pro stays exclusively on your own device inside your browser's local storage (`IndexedDB`, `chrome.storage.local`, and `chrome.storage.session`):
- **Download History & Deduplication Database:** Shortcodes, media IDs, usernames, and local filenames of media you chose to download, used solely to prevent duplicate downloads.
- **Bulk Download Checkpoints & Queue:** Active/paused download tasks and profile/collection scan checkpoints so you can pause and resume reliably.
- **Preferences:** Your chosen theme, download mode (Browser Downloads or Direct Folder Write), carousel mode, speed profile, and auto-backup settings.
- **Manual / Automatic JSON Backups:** Saved locally to your own Downloads folder so you can restore your history after a browser or PC reset.
- **Diagnostic Logs:** Stored temporarily in local session storage only for troubleshooting inside the extension's Diagnostics page and never sent anywhere automatically.

## 3. Network Requests
IG Downloader Pro only communicates directly from your browser session with:
- **Instagram & Meta Media CDNs (`instagram.com`, `cdninstagram.com`, `fbcdn.net`):** Exclusively to fetch and download the media you explicitly request using your own active browser session.
- **GitHub Releases (`api.github.com` — non-store manual installs only):** Manually installed builds from GitHub periodically check `api.github.com/repos/BulentBt5/IG-Downloader-Pro/releases/latest` solely to notify you of new versions. Chrome Web Store and Edge Add-ons installs automatically disable this check and rely exclusively on the browser's built-in store updater.

No analytics, telemetry, ads, or external developer servers are contacted.

## 4. Permissions Justification
- **`downloads`:** Saves requested photos, videos, Reels, Stories, and local JSON backups into organized subfolders inside your Downloads directory.
- **`storage` & `unlimitedStorage`:** Stores your local settings, checkpoints, and large deduplication history inside your browser without hitting small storage quotas.
- **`alarms`:** Keeps active bulk downloads, scheduled folder checks, and queue recovery resilient when the Manifest V3 service worker sleeps.
- **`scripting`:** Coordinates content-script interaction on active Instagram tabs when needed for media extraction and bulk download control.
- **`webRequest`:** Observes media CDN response headers on Instagram domains solely to identify high-resolution video/photo URLs and file types for user-initiated downloads.
- **`offscreen`:** Performs direct folder file writes (File System Access API) and media blob handling safely in an offscreen document when Direct Folder Write mode is enabled.
- **`notifications`:** Optionally displays local desktop notifications when bulk downloads finish or when a Direct Folder Write permission needs re-authorization.
- **`sidePanel`:** Displays the live download queue, status, and recent downloads in Chrome's native Side Panel.

## 5. Third-Party Links
IG Downloader Pro includes optional links to the developer's website ([bulentbt5.github.io](https://bulentbt5.github.io/)) and [Buy Me a Coffee](https://buymeacoffee.com/bulentbengi) for users who voluntarily choose to view other projects or support development. Visiting external websites is governed by their respective privacy policies.

## 6. Contact
If you have any questions about this Privacy Policy, you may open an issue on the public repository or visit the developer's website:
- GitHub Issues: https://github.com/BulentBt5/IG-Downloader-Pro/issues
- Website: https://bulentbt5.github.io/
