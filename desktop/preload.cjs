const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("perklynDesktop", {
  setExpanded: (expanded) =>
    ipcRenderer.send("connect-plus:expanded", Boolean(expanded)),
  close: () => ipcRenderer.send("connect-plus:close"),
})
