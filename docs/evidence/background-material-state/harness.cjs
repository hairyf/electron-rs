
const { app, BrowserWindow, desktopCapturer, screen } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const out = process.env.CAPTURE_DIR
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const log = (...a) => { fs.appendFileSync(path.join(out, 'log.txt'), a.join(' ') + '\n'); console.log(...a) }
const page = (body, extra = '') => 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;' + extra + '}</style></head><body>' + body + '</body></html>')

async function capture(name, bounds) {
  const { width, height } = screen.getPrimaryDisplay().size
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } })
  const image = sources[0].thumbnail
  const size = image.getSize()
  const scaleX = size.width / width, scaleY = size.height / height
  const x = Math.max(0, Math.round(bounds.x * scaleX)), y = Math.max(0, Math.round(bounds.y * scaleY))
  const crop = image.crop({ x, y, width: Math.min(size.width - x, Math.round(bounds.width * scaleX)), height: Math.min(size.height - y, Math.round(bounds.height * scaleY)) })
  fs.writeFileSync(path.join(out, name + '-crop.png'), crop.toPNG())
  const bitmap = crop.toBitmap()
  let r = 0, g = 0, b = 0, count = 0
  for (let i = 0; i + 3 < bitmap.length; i += 4 * 53) { b += bitmap[i]; g += bitmap[i + 1]; r += bitmap[i + 2]; count++ }
  log('sample', name, JSON.stringify({ r: Math.round(r / count), g: Math.round(g / count), b: Math.round(b / count) }))
}

app.whenReady().then(async () => {
  const { width, height } = screen.getPrimaryDisplay().size
  const backdrop = new BrowserWindow({ x: 0, y: 0, width, height, frame: false, show: true, focusable: false,
    alwaysOnTop: true, skipTaskbar: true, webPreferences: { backgroundThrottling: false } })
  await backdrop.loadURL(page('', 'background:repeating-linear-gradient(45deg,#ff0044 0 120px,#00ff88 120px 240px,#0044ff 240px 360px);'))
  const subject = new BrowserWindow({ x: 180, y: 140, width: 900, height: 620, transparent: false, frame: false,
    backgroundColor: '#00000000', backgroundMaterial: 'acrylic', show: true, hasShadow: false, skipTaskbar: true,
    alwaysOnTop: true, webPreferences: { backgroundThrottling: false } })
  await subject.loadURL(page('<div style="position:absolute;left:20px;top:20px;color:#fff;font:16px sans-serif">opaque-window acrylic</div>', 'background:transparent;color:#fff;'))
  const poker = new BrowserWindow({ x: width - 360, y: height - 260, width: 320, height: 200, frame: false, show: false,
    backgroundColor: '#111111', skipTaskbar: true, alwaysOnTop: true, webPreferences: { backgroundThrottling: false } })
  await poker.loadURL(page('<div style="color:#fff;font:14px sans-serif;padding:20px">focus poker</div>', 'background:#111;'))

  subject.moveTop(); subject.focus()
  await sleep(2500)
  log('focus1 subject=' + subject.isFocused() + ' poker=' + poker.isFocused())
  await capture('active', subject.getBounds())
  poker.show(); poker.moveTop(); poker.focus()
  await sleep(1500)
  log('focus2 subject=' + subject.isFocused() + ' poker=' + poker.isFocused())
  await capture('inactive', subject.getBounds())
  subject.moveTop(); subject.focus()
  await sleep(1200)
  await capture('active-2', subject.getBounds())
  let reapplies = 0
  subject.on('blur', () => { reapplies++; subject.setBackgroundMaterial('acrylic'); log('reapplied', reapplies) })
  poker.moveTop(); poker.focus()
  await sleep(1500)
  log('focus4 subject=' + subject.isFocused() + ' poker=' + poker.isFocused() + ' reapplies=' + reapplies)
  await capture('forced', subject.getBounds())
  log('done')
  app.quit()
}).catch(error => { fs.appendFileSync(path.join(out, 'log.txt'), 'ERROR ' + error.stack + '\n'); app.exit(1) })
