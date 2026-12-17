# AniSkipper

<img src="assets/aniskipper-logo.png" alt="AniSkipper logo" width="184" height="184" />

Skip an opening in an HTML5 video with a player button, configurable keyboard shortcut, or the extension popup. AniSkipper runs only on sites you enable. It does not collect or transmit your viewing activity.

![AniSkipper popup demo](assets/showcase-popup.gif)

## Use

1. After installing, click **Allow access** in the setup tab and confirm the browser prompt once. If you skip setup, **Add current page** brings it back.
2. Open AniSkipper from your browser toolbar and select **Add current page**, or enter an HTTP(S) address manually. Adding more pages does not prompt again. If AniSkipper highlights **Reload this tab**, reload once. **Player detected** means the video is ready to skip.
3. Choose the skip duration, keyboard shortcut, and one of the four player corners. Then click the player button, use the shortcut, or click **Skip now** in the popup.

A rule for `https://example.com/show` covers that path and its subpaths, not the rest of the site. Browser prompts grant access at host level, and the extension applies the narrower path rule itself. Embedded players on other domains work automatically inside top-level pages on your list. The one-time browser grant covers all HTTP(S) hosts; AniSkipper still only operates on top-level pages you explicitly add. Remove a rule to stop AniSkipper on that page, or revoke access in your browser.

## Install a development build

- **Firefox desktop:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `manifest.json` or the XPI. An unsigned XPI is not a permanent install.
- **Chrome/Chromium:** extract the Chrome ZIP, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the folder containing `manifest.json`.

## Build and test

Run from the repository root with PowerShell 7 and Node.js 22+:

```powershell
node --test
./build-xpi.ps1
./build-chrome.ps1
./verify-packages.ps1 -FirefoxLint
```

The versioned Firefox XPI and Chrome ZIP are created in `dist/`. The extension has no runtime dependencies. CI checks both archive layouts and runs Mozilla's linter on the actual Firefox package.

See the [privacy policy](PRIVACY.md) and [store checklist](STORE-RELEASE.md) for submission preparation. A commit to the main branch does not publish to either store.
