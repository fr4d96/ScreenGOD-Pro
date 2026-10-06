// Renders manual.html to a PDF using the Electron already in this repo.
// Run from the ScreenGod directory:  npx electron <this file>
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const SRC = process.env.MANUAL_SRC;
const OUT = process.env.MANUAL_OUT;
// Footer label; the admin manual is the default.
const FOOTER = process.env.MANUAL_FOOTER || 'Game Master Manual';

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 1600,
    webPreferences: { offscreen: true },
  });

  await win.loadFile(SRC);
  // Let webfonts and layout settle before capture.
  await new Promise((r) => setTimeout(r, 2500));

  const data = await win.webContents.printToPDF({
    pageSize: 'A4',
    printBackground: true,
    margins: { marginType: 'custom', top: 0, bottom: 0, left: 0, right: 0 },
    preferCSSPageSize: true,
    generateDocumentOutline: true,
    displayHeaderFooter: true,
    headerTemplate: '<span></span>',
    footerTemplate: '<div style="width:100%;font:7.5pt Helvetica,Arial,sans-serif;color:#9c9382;padding:0 15mm;display:flex;justify-content:space-between"><span>ScreenGOD · ' + FOOTER + '</span><span><span class="pageNumber"></span></span></div>',
    generateTaggedPDF: true,
  });

  fs.writeFileSync(OUT, data);
  console.log('WROTE ' + OUT + ' ' + (data.length / 1024).toFixed(0) + ' KB');
  app.quit();
}).catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
