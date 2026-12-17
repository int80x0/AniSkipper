# Store submission checklist

Nothing is submitted automatically. GitHub CI archives an unsigned Firefox XPI and a Chrome ZIP. A matching `v<version>` tag can publish those binaries to GitHub Releases only. Use separate store dashboards for signing/review.

## Build and smoke test

Run PowerShell 7 from the repository root with Node.js 22+:

```powershell
node --test
./build-xpi.ps1
./build-chrome.ps1
./verify-packages.ps1 -FirefoxLint
```

- Firefox desktop: load the XPI temporarily in `about:debugging#/runtime/this-firefox`. This is not a signed build. Do not promise Android support without device QA.
- Chrome: extract the ZIP, turn on Developer mode in `chrome://extensions`, and choose **Load unpacked** on the extracted folder containing `manifest.json`.
- Test with an HTML5 video on an HTTP(S) page you are authorized to use. Check inactive behavior before opt-in; add the site, grant it, reload; check popup, player button and hotkey. Check path rules, disabling a site, denied or revoked permission, a second video/iframe, no-video status, and EN/DE text.
- Capture store screenshots using your own video or authorized footage. Do not include personal browsing details, copyrighted artwork without permission, or third-party marks suggesting affiliation. Existing demo GIF is not proof of submission-ready store media.

## Listing copy

**Single purpose:** Seek forward by a configurable number of seconds in an HTML5 video when the viewer clicks a button or presses a shortcut, on sites enabled by the viewer.

**Short description:** Skip an opening on an enabled site with a player button or keyboard shortcut. Choose the skip duration and button position.

**Test instructions for reviewers:** Open a page with an HTML5 video (a local test page with your own video works). In the setup tab, click **Allow access** and approve the browser prompt once. Then open AniSkipper on your video page, choose **Add current page**, and reload. If you skipped setup, adding a page opens the setup tab with that page queued. Start the video, then use the player button, keyboard shortcut, or **Skip now**. For a cross-origin embedded player, the single setup grant is enough. Verify that the player is ignored when the top-level page is not enabled.

## Privacy and permission disclosures

Use the published [privacy policy](https://github.com/int80x0/AniSkipper/blob/master/PRIVACY.md) once the file is on the default branch, or publish the same verified text at an appropriate stable URL. Check the URL is publicly accessible before providing it to a store. Review each dashboard declaration against the final uploaded build.

| Permission | What AniSkipper uses it for |
| --- | --- |
| `storage` | Keeps preferences and site rules locally. |
| `activeTab` | Reads the current tab address when the toolbar popup is opened, so the viewer can enable the current page. |
| `scripting` | Registers the bundled player-control script only for explicitly granted sites. |
| `webNavigation` | Finds frames in the active tab and rechecks authorization when an enabled single-page site changes routes. |
| Optional HTTP(S) access | Requested once as an optional grant from the setup tab, with a browser confirmation. All HTTP(S) hosts are covered because third-party player domains vary; the bundled script only acts inside approved top-level pages. No host access is granted just by installing; path rules are still applied locally. |

Firefox declares no data collection. There is no remote executable code, external analytics, browsing-history upload, or account requirement.

## Upload after approval

1. **Chrome Web Store:** In the [Developer Dashboard](https://chrome.google.com/webstore/devconsole), upload `dist/AniSkipper-chrome-<version>.zip`, complete listing assets, support/privacy details and permission justifications, then review and submit when the publisher is ready. [Google instructions](https://developer.chrome.com/docs/webstore/publish/).
2. **Firefox Add-ons:** In [AMO Developer Hub](https://addons.mozilla.org/developers/), upload `dist/AniSkipper-firefox-<version>.xpi` as a listed add-on or as an update to its existing matching Gecko ID. Complete listing details and declarations. The code is unminified; if AMO asks for source, provide this revision plus these build instructions. [Mozilla instructions](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/).
3. Confirm publisher access, store-approved version and public listing URLs before promoting them in README. Do not claim Firefox signing or store approval based on local lint.
