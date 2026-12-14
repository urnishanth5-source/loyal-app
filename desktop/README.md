# Perklyn Connect+ for Windows

Connect+ is a Windows-only Electron companion that loads the Perklyn business
portal in a transparent, always-on-top window.

## Preview against the local app

The Vite server must already be running. In Windows PowerShell:

```powershell
$env:PERKLYN_URL="http://localhost:8443/?connectPlus=1"
pnpm connect:dev
```

## Build the Windows installer

Run on a Windows computer:

```powershell
pnpm install
pnpm connect:dist:win
```

The installer is written to `release-connect-plus/`.

Connect+ intentionally exits with an unavailable message on macOS and Linux.
Android system overlays require a separate native Android companion; a browser
or installed PWA cannot draw above other applications.
