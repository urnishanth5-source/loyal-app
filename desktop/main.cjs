const { app, BrowserWindow, dialog, ipcMain, screen } = require("electron")
const path = require("node:path")

const appUrl =
  process.env.PERKLYN_URL || "https://www.perklyn.in/?connectPlus=1"

if (process.platform !== "win32") {
  app.whenReady().then(() => {
    dialog.showErrorBox(
      "Connect+ unavailable",
      "Perklyn Connect+ is only available for Windows.",
    )
    app.quit()
  })
} else {
  let window
  const createWindow = () => {
    const workArea = screen.getPrimaryDisplay().workArea
    window = new BrowserWindow({
      width: 460,
      height: 760,
      x: workArea.x + workArea.width - 480,
      y: workArea.y + 24,
      minWidth: 220,
      minHeight: 60,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    window.setAlwaysOnTop(true, "floating")
    window.loadURL(appUrl)
    window.once("ready-to-show", () => window.show())
  }

  app.whenReady().then(createWindow)
  app.on("window-all-closed", () => app.quit())

  ipcMain.on("connect-plus:expanded", (_event, expanded) => {
    if (!window) return
    const current = window.getBounds()
    const width = expanded ? 390 : 220
    const height = expanded ? 620 : 64
    window.setBounds({
      x: current.x + current.width - width,
      y: current.y,
      width,
      height,
    })
  })
  ipcMain.on("connect-plus:close", () => app.quit())
}
