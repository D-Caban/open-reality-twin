// VoxelMind desktop: a window on the VoxelMind engine running on this computer.
//
// The engine is the same API the web app uses (api/), frozen with PyInstaller into resources/api/voxelmind-api.
// It serves the built viewer (resources/web) itself, so the window simply opens http://127.0.0.1:<port>/ and the
// viewer talks to its engine on its own origin, exactly as `./run.sh` does. Files stay on this computer.
//
// Development (no installer): `npm start` here runs the engine unfrozen with the `python` on PATH and serves
// ../web/dist (build it first: cd web && npm run build). VOXELMIND_PYTHON picks another interpreter.

const { app, BrowserWindow, dialog, shell } = require('electron')
const { spawn, execFile } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const isWin = process.platform === 'win32'
let engine = null
let quitting = false
let logStream = null

if (!app.requestSingleInstanceLock()) app.quit()
// a 3-D app must not lose WebGL on machines without a usable GPU (VMs, Remote Desktop): let Chromium fall back to
// its software renderer there; with a GPU it is never used
app.commandLine.appendSwitch('enable-unsafe-swiftshader')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** How to start the engine: the frozen build when packaged, the repository's Python sources otherwise. */
function engineCommand() {
  if (app.isPackaged) {
    const dir = path.join(process.resourcesPath, 'api', 'voxelmind-api')
    return { cmd: path.join(dir, isWin ? 'voxelmind-api.exe' : 'voxelmind-api'), args: [], cwd: dir,
      web: path.join(process.resourcesPath, 'web') }
  }
  const repo = path.resolve(__dirname, '..')
  const frozen = path.join(__dirname, 'build', 'api', 'voxelmind-api', isWin ? 'voxelmind-api.exe' : 'voxelmind-api')
  const web = path.join(repo, 'web', 'dist')
  if (process.env.VOXELMIND_USE_FROZEN && fs.existsSync(frozen)) return { cmd: frozen, args: [], cwd: path.dirname(frozen), web }
  return { cmd: process.env.VOXELMIND_PYTHON || (isWin ? 'python' : 'python3'),
    args: [path.join(__dirname, 'api', 'voxelmind_api.py')], cwd: repo, web }
}

async function waitForEngine(port, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (engine && engine.exitCode !== null) throw new Error(`the engine stopped (exit code ${engine.exitCode})`)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`the engine did not answer within ${Math.round(ms / 1000)} s`)
}

/** End the engine and its job processes; `done` runs once it has exited (forced after 3 s). */
function stopEngine(done = () => {}) {
  if (!engine || engine.exitCode !== null || engine.signalCode) return done()
  const signal = (sig) => {
    // job steps run in child processes of the engine: end the whole tree
    if (isWin) execFile('taskkill', ['/pid', String(engine.pid), '/T', '/F'], () => {})
    else try { process.kill(-engine.pid, sig) } catch { try { engine.kill(sig) } catch { /* gone */ } }
  }
  const force = setTimeout(() => signal('SIGKILL'), 3000)
  engine.once('exit', () => { clearTimeout(force); done() })
  signal('SIGTERM')
}

function splash() {
  const win = new BrowserWindow({ width: 420, height: 220, frame: false, resizable: false, show: true,
    backgroundColor: '#0f1115', webPreferences: { sandbox: true } })
  const html = `<body style="margin:0;font:15px system-ui,sans-serif;color:#e8eaed;background:#0f1115;display:flex;
    flex-direction:column;align-items:center;justify-content:center;height:100vh">
    <div style="font-size:22px;font-weight:600;margin-bottom:10px">VoxelMind</div>
    <div style="opacity:.7">Starting the engine…</div></body>`
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  return win
}

async function start() {
  const userData = app.getPath('userData')
  const logDir = path.join(userData, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  const logFile = path.join(logDir, 'engine.log')
  logStream = fs.createWriteStream(logFile, { flags: 'w' })

  const wait = splash()
  const port = await freePort()
  const { cmd, args, cwd, web } = engineCommand()
  const env = {
    ...process.env,
    PORT: String(port),
    ORT_DATA_DIR: path.join(userData, 'jobs'),
    ORT_WEB_DIST: web,
    // a desktop keeps its projects longer than a shared server (30 days); 0 would keep them forever
    ORT_JOB_TTL_HOURS: process.env.ORT_JOB_TTL_HOURS || '720',
    PYTHONUNBUFFERED: '1',
    VOXELMIND_PARENT_PID: String(process.pid), // the engine exits if this app dies without stopping it
  }
  delete env.BLOB_READ_WRITE_TOKEN // never the shared web store: one computer, one disk
  logStream.write(`[voxelmind] ${cmd} ${args.join(' ')} on port ${port}\n`)
  engine = spawn(cmd, args, { cwd, env, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] })
  engine.stdout.pipe(logStream, { end: false })
  engine.stderr.pipe(logStream, { end: false })
  engine.on('error', (err) => logStream.write(`[voxelmind] could not start the engine: ${err.message}\n`))
  engine.on('exit', (code) => {
    logStream.write(`[voxelmind] engine exited (${code})\n`)
    if (!quitting && BrowserWindow.getAllWindows().length) {
      dialog.showErrorBox('VoxelMind', `The engine stopped unexpectedly (exit code ${code}).\n\nLog: ${logFile}`)
      app.quit()
    }
  })

  try {
    // the first start after installing can be slow: antivirus scans the engine's libraries
    await waitForEngine(port, 180_000)
  } catch (err) {
    wait.close()
    quitting = true
    dialog.showErrorBox('VoxelMind', `Could not start the engine: ${err.message}.\n\nLog: ${logFile}`)
    app.quit()
    return
  }

  const win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 900, minHeight: 600, show: false, backgroundColor: '#0f1115',
    title: 'VoxelMind', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  const origin = `http://127.0.0.1:${port}`
  // links to other sites open in the browser; the window only ever shows the engine's own pages
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(origin)) shell.openExternal(url)
    return { action: url.startsWith(origin) ? 'allow' : 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(origin)) { e.preventDefault(); shell.openExternal(url) }
  })
  win.once('ready-to-show', () => { wait.close(); win.show() })
  await win.loadURL(`${origin}/`)
}

app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows()
  if (win) { if (win.isMinimized()) win.restore(); win.focus() }
})
app.whenReady().then(start)
// hold the quit until the engine has stopped, so no engine process outlives the app
let engineStopped = false
app.on('will-quit', (e) => {
  quitting = true
  if (engineStopped) return
  e.preventDefault()
  stopEngine(() => { engineStopped = true; app.quit() })
})
app.on('window-all-closed', () => app.quit())
