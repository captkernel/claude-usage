# UI harness: render the Details window headlessly

Renders the Details window in a headless browser with your own data, so you can take
screenshots without driving the real desktop.

1. If the markup in `src/renderer/details.html` changed, copy its body into `details.html` here.
   Script tags are replaced by the mocked APIs at the top of this file.
2. Run `node build.js`. It writes `fixture.js` from `%APPDATA%\Claude Usage`
   (`last-usage.json`, `history.json`, `learnings-last.json`) plus today's transcripts.
   The account name and email are dropped. `fixture.js` still holds your real usage
   and project names, so it is git-ignored. Do not commit it.
3. Take a screenshot, for example with Edge:

   ```
   msedge --headless=new --allow-file-access-from-files --hide-scrollbars --window-size=1707,1100 --screenshot=out.png "file:///<path-to-repo>/scripts/ui-harness/details.html?tab=usage"
   ```

   Use `?tab=learnings` for the Learnings tab.
