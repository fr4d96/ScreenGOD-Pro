# Fetching the Electron binary by hand

For when `node_modules/electron/dist/` holds only a license file after `npm install`.

If that only shows `LICENSES.chromium.html` (no `Electron.app` on macOS / no `electron.exe` on
Windows / no `electron` binary on Linux), the binary needs to be fetched manually:

```bash
npm approve-scripts --allow-scripts-pending
npm rebuild electron sharp
node node_modules/electron/install.js
ls node_modules/electron/dist/
```

If it's *still* missing after that (seen once in a sandboxed macOS environment where the postinstall
ran but silently failed to extract), check for an already-downloaded zip in the Electron cache and
extract it by hand:

```bash
find ~/Library/Caches/electron ~/.cache/electron -iname "electron-v*.zip" 2>/dev/null
```

If a matching zip exists (matching the version in `node_modules/electron/package.json`), extract it and
fix `path.txt` (which must contain the *relative path to the binary inside dist/*, not the version
string — this is what `node_modules/electron/index.js` reads to resolve `require('electron')`):

```bash
cd node_modules/electron
unzip -o -q <path-to-cached-zip> -d dist
# macOS:
printf 'Electron.app/Contents/MacOS/Electron' > path.txt
# Windows: printf 'electron.exe' > path.txt
# Linux:   printf 'electron' > path.txt
cd ../..
```
