# Streamline PWA

A GitHub Pages-ready, iPhone-first video queue/player prototype inspired by the touch-oriented StreamTube project. This is a separate web implementation; it does not contain or port StreamTube/SmartTube's Android playback engine.

## Deploy to GitHub Pages

1. Create a new GitHub repository (for example `streamline-pwa`).
2. Upload **the contents of this folder** to the repository root (not the folder itself).
3. In the repository, open **Settings → Pages**.
4. Under **Build and deployment**, choose **Deploy from a branch**, select `main` and `/ (root)`, then Save.
5. Wait for GitHub Pages to publish. Your URL will look like `https://YOUR-USERNAME.github.io/streamline-pwa/`.
6. On iPhone, open that URL in Safari → Share → **Add to Home Screen**.

## Current features

- Responsive iPhone-first interface and installable PWA shell
- YouTube video URL parsing (standard, Shorts, youtu.be, embed and live URLs)
- YouTube IFrame playback with custom surrounding player controls
- Queue, next/previous, shuffle, saved videos, history and named playlists
- Queue/library state stored locally in the browser
- Basic offline app shell caching
- Optional screen wake lock where supported

## Current limitations

- Search sends the query to YouTube in a new tab. You can paste a video URL into the home search field to add/play it in Streamline.
- YouTube's official embedded player is the playback source. Ads may appear; YouTube may restrict some videos from embedding.
- iOS background playback and lock-screen controls are not guaranteed for a Home Screen web app. The wake-lock option only prevents screen dimming while the app is active and supported.
- YouTube account sign-in, subscriptions, comments, likes, SponsorBlock, downloads, casting and direct stream extraction are not implemented.
- This app does not collect or send your queue to a server; app state is kept in local browser storage. YouTube's own embed still contacts YouTube.

## Technical notes

No build step or dependencies are required. GitHub Pages serves the static files directly. The app uses the YouTube IFrame Player API and Google Fonts. A future playback adapter can replace the IFrame layer without rewriting the queue/library UI.
