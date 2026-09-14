Get Node (my version is v22.18.0) and then navigate to project in console:
npm install (for dependencies)
npm start (to run app)

## Windows firewall, and why the portable build unpacks to a fixed folder

The venue's room PCs, display PCs and iPads reach ScreenGOD over the LAN, so
Windows Firewall asks once per program whether to allow it. Answering Allow
writes a rule for that program's exact path.

A portable exe unpacks itself into %TEMP% and runs from there, and
electron-builder names that folder randomly by default - a different path on
every launch, so the rule never matched again and the prompt came back every
time, most visibly after an update installed a new version.

`build.portable.unpackDirName` in package.json pins it to `%TEMP%\ScreenGOD`.
One Allow then covers every later launch and every later version, MediaMTX
(which streams the cameras from the same folder, and asks separately)
included.

The trade-off: the launcher empties that folder when it starts and when it
exits, so two copies of ScreenGOD must not run at once on the same PC - the
second would delete the first one's files. One copy per PC is how the venue
runs, and how a portable build is meant to be used.

An admin who would rather not be asked at all can add firewall rules for the
ports instead (the local server's LOCAL_SERVER_PORT, and MediaMTX's WebRTC
ports), which needs an administrator prompt on that PC.
