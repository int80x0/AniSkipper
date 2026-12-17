# AniSkipper

Skip an opening in an HTML5 video with a player button, configurable keyboard shortcut, or the extension popup. AniSkipper runs only on sites you enable. It does not collect or transmit your viewing activity.

![AniSkipper popup demo](assets/showcase-popup.gif)

## Use

1. Open AniSkipper from your browser toolbar and select **Add current page**, or enter an HTTP(S) address manually.
2. Approve access to that site in the browser prompt and reload the page. After upgrading from 1.2, previously saved sites may need approval again.
3. Choose the skip duration, keyboard shortcut, and button position. Then click the player button, use the shortcut, or click **Skip now** in the popup.

A rule for `https://example.com/show` covers that path and its subpaths, not the rest of the site. Browser prompts grant access at host level, and the extension applies the narrower path rule itself. For a cross-origin embedded player, also allow its address. Removing the last rule for a host/protocol revokes its extension access.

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
