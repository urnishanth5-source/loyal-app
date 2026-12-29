import { FormEvent, useEffect, useMemo, useState } from "react"
import { InlineLoading } from "./loading/PerklynLoading"

type ConnectCustomer = {
  id: number
  name: string
  phone: string
  points: number
}

type IslandView = "home" | "add" | "issue" | "manual" | "nfc" | "rfid"
type PointFeatures = Record<"points" | "nfc" | "rfid", boolean>
type SetupPlatform = "windows" | "android" | "desktop-unavailable"

type DesktopBridge = {
  setExpanded: (expanded: boolean) => void
  close: () => void
}

declare global {
  interface Window {
    perklynDesktop?: DesktopBridge
  }
}

const getPlatform = () => {
  const agent = navigator.userAgent.toLowerCase()
  if (agent.includes("windows")) return "windows"
  if (agent.includes("android")) return "android"
  if (agent.includes("mac")) return "mac"
  if (agent.includes("linux")) return "linux"
  return "other"
}

function ConnectIsland({
  businessName,
  customers,
  desktopMode,
  features,
  onAddCustomer,
  onIssueManual,
  onIssueNfc,
  onOpenRfid,
}: {
  businessName: string
  customers: ConnectCustomer[]
  desktopMode: boolean
  features: PointFeatures
  onAddCustomer: (name: string, phone: string) => Promise<void>
  onIssueManual: (customerId: number, points: number) => Promise<void>
  onIssueNfc: (points: number, reason: string) => Promise<void>
  onOpenRfid: () => void
}) {
  const [expanded, setExpanded] = useState(!desktopMode)
  const [view, setView] = useState<IslandView>("home")
  const [name, setName] = useState("")
  const [phone, setPhone] = useState("")
  const [query, setQuery] = useState("")
  const [customerId, setCustomerId] = useState<number | null>(null)
  const [points, setPoints] = useState("")
  const [nfcReason, setNfcReason] = useState("")
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const matches = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return customers.slice(0, 4)
    return customers
      .filter((customer) =>
        `${customer.name} ${customer.phone}`.toLowerCase().includes(normalized),
      )
      .slice(0, 5)
  }, [customers, query])

  useEffect(() => {
    window.perklynDesktop?.setExpanded(expanded)
  }, [expanded])

  const goHome = () => {
    setView("home")
    setMessage("")
  }
  const submitCustomer = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage("")
    try {
      await onAddCustomer(name.trim(), phone.trim())
      setName("")
      setPhone("")
      setMessage("Customer added successfully.")
      setView("home")
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to add customer.")
    } finally {
      setBusy(false)
    }
  }
  const submitPoints = async (event: FormEvent) => {
    event.preventDefault()
    const amount = Math.floor(Number(points))
    if (!customerId || !Number.isFinite(amount) || amount <= 0) {
      setMessage("Choose a customer and enter valid points.")
      return
    }
    setBusy(true)
    setMessage("")
    try {
      await onIssueManual(customerId, amount)
      setPoints("")
      setMessage("Points issued successfully.")
      setView("home")
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to issue points.")
    } finally {
      setBusy(false)
    }
  }
  const submitNfcPoints = async (event: FormEvent) => {
    event.preventDefault()
    const amount = Math.floor(Number(points))
    if (!Number.isFinite(amount) || amount <= 0) {
      setMessage("Enter a valid number of points.")
      return
    }
    setBusy(true)
    setMessage("")
    try {
      await onIssueNfc(amount, nfcReason.trim())
      setPoints("")
      setNfcReason("")
      setMessage("NFC points are ready to claim for five minutes.")
      setView("home")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to issue NFC points.",
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className={`connect-island ${expanded ? "expanded" : "collapsed"} ${
        desktopMode ? "desktop" : "preview"
      }`}
    >
      <header
        className="connect-island-head"
        onClick={() => {
          if (!expanded) setExpanded(true)
        }}
        role={!expanded ? "button" : undefined}
        tabIndex={!expanded ? 0 : undefined}
        onKeyDown={(event) => {
          if (
            !expanded &&
            (event.key === "Enter" || event.key === " ")
          ) {
            event.preventDefault()
            setExpanded(true)
          }
        }}
      >
        <span className="connect-island-logo">P</span>
        <span>
          <b>Perklyn</b>
          {expanded && <small>{businessName}</small>}
        </span>
        {expanded && view !== "home" && (
          <button type="button" onClick={goHome}>
            Back
          </button>
        )}
        {desktopMode && expanded && (
          <button
            type="button"
            className="connect-island-collapse"
            onClick={() => {
              goHome()
              setExpanded(false)
            }}
            aria-label="Collapse Connect+"
          >
            —
          </button>
        )}
      </header>
      {expanded && (
        <div className="connect-island-body">
          {view === "home" && (
            <>
              <div className="connect-island-kicker">Connect+ quick actions</div>
              <button
                type="button"
                className="connect-island-action"
                onClick={() => setView("add")}
              >
                <span>+</span>
                <b>Add customer</b>
                <small>Manual customer entry</small>
              </button>
              <button
                type="button"
                className="connect-island-action"
                onClick={() => setView("issue")}
              >
                <span>↗</span>
                <b>Issue points</b>
                <small>Manual, NFC or RFID</small>
              </button>
            </>
          )}
          {view === "add" && (
            <form className="connect-island-form" onSubmit={submitCustomer}>
              <b>Add customer</b>
              <label>
                Customer name
                <input
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Customer name"
                />
              </label>
              <label>
                Phone number
                <input
                  required
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  placeholder="+91 00000 00000"
                />
              </label>
              <button disabled={busy} type="submit">
                {busy ? <InlineLoading label="Adding customer" /> : "Add customer"}
              </button>
            </form>
          )}
          {view === "issue" && (
            <div className="connect-issue-options">
              <button type="button" disabled={!features.points} onClick={() => setView("manual")}>
                <b>Manual</b>
                <small>{features.points ? "Search customer and add points" : "Not enabled for this business"}</small>
              </button>
              <button type="button" disabled={!features.nfc} onClick={() => setView("nfc")}>
                <b>NFC</b>
                <small>{features.nfc ? "Issue with an activated card" : "Not enabled for this business"}</small>
              </button>
              <button type="button" disabled={!features.rfid} onClick={() => setView("rfid")}>
                <b>RFID</b>
                <small>{features.rfid ? "Activate, scan and issue" : "Not enabled for this business"}</small>
              </button>
            </div>
          )}
          {view === "manual" && (
            <form className="connect-island-form" onSubmit={submitPoints}>
              <b>Manual points</b>
              <label>
                Search customer
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Name or phone"
                />
              </label>
              <div className="connect-customer-results">
                {matches.map((customer) => (
                  <button
                    type="button"
                    className={customerId === customer.id ? "selected" : ""}
                    key={customer.id}
                    onClick={() => setCustomerId(customer.id)}
                  >
                    <span>
                      <b>{customer.name}</b>
                      <small>{customer.phone}</small>
                    </span>
                    <strong>{customer.points} pts</strong>
                  </button>
                ))}
              </div>
              <label>
                Points to add
                <input
                  required
                  min="1"
                  inputMode="numeric"
                  type="number"
                  value={points}
                  onChange={(event) => setPoints(event.target.value)}
                  placeholder="0"
                />
              </label>
              <button disabled={busy || !customerId || !features.points} type="submit">
                {busy ? <InlineLoading label="Issuing points" /> : "Issue points"}
              </button>
            </form>
          )}
          {view === "nfc" && (
            <form className="connect-island-form" onSubmit={submitNfcPoints}>
              <span>NFC</span>
              <b>Issue points with NFC</b>
              <p>
                Only previously activated cards can claim this issue. Card
                activation remains exclusively in the main Perklyn app.
              </p>
              <label>
                Points
                <input
                  required
                  min="1"
                  inputMode="numeric"
                  type="number"
                  value={points}
                  onChange={(event) => setPoints(event.target.value)}
                  placeholder="0"
                />
              </label>
              <label>
                Reason
                <input
                  value={nfcReason}
                  onChange={(event) => setNfcReason(event.target.value)}
                  placeholder="Purchase or visit"
                />
              </label>
              <button disabled={busy || !features.nfc} type="submit">
                {busy ? <InlineLoading label="Preparing points" /> : "Issue for 5 minutes"}
              </button>
            </form>
          )}
          {view === "rfid" && (
            <div className="connect-hardware-card">
              <span>RFID</span>
              <b>RFID card tools</b>
              <p>
                Activate a card, scan a connected card, and issue points using
                your keyboard-compatible RFID reader.
              </p>
              <button type="button" disabled={!features.rfid} onClick={onOpenRfid}>
                Open RFID tools
              </button>
            </div>
          )}
          {message && (
            <div className="connect-island-message" role="status">
              {message}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export default function ConnectPlus({
  businessName,
  customers,
  desktopMode = false,
  features,
  onClose,
  onAddCustomer,
  onIssueManual,
  onIssueNfc,
  onOpenRfid,
}: {
  businessName: string
  customers: ConnectCustomer[]
  desktopMode?: boolean
  features: PointFeatures
  onClose: () => void
  onAddCustomer: (name: string, phone: string) => Promise<void>
  onIssueManual: (customerId: number, points: number) => Promise<void>
  onIssueNfc: (points: number, reason: string) => Promise<void>
  onOpenRfid: () => void
}) {
  const platform = getPlatform()
  const [setupPlatform, setSetupPlatform] = useState<SetupPlatform>(
    platform === "windows"
      ? "windows"
      : platform === "android"
        ? "android"
        : "desktop-unavailable",
  )
  useEffect(() => {
    if (!desktopMode) return
    document.documentElement.dataset.connectPlus = "true"
    return () => {
      delete document.documentElement.dataset.connectPlus
    }
  }, [desktopMode])

  if (desktopMode) {
    return (
      <main className="connect-desktop-shell">
        <ConnectIsland
          businessName={businessName}
          customers={customers}
          desktopMode
          features={features}
          onAddCustomer={onAddCustomer}
          onIssueManual={onIssueManual}
          onIssueNfc={onIssueNfc}
          onOpenRfid={onOpenRfid}
        />
      </main>
    )
  }

  return (
    <div className="connect-plus-backdrop" onMouseDown={onClose}>
      <section
        className="connect-plus-workspace"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="connect-plus-header">
          <div>
            <div className="page-kicker">Business feature</div>
            <h2>Connect+</h2>
            <p>Keep essential Perklyn actions beside the software you use.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close Connect+">
            ×
          </button>
        </header>
        <div className="connect-plus-layout">
          <div className="connect-plus-info">
            <div className="connect-platform-options" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={setupPlatform === "windows"}
                className={setupPlatform === "windows" ? "active" : ""}
                onClick={() => setSetupPlatform("windows")}
              >
                <b>Windows</b>
                <small>Available</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={setupPlatform === "android"}
                className={setupPlatform === "android" ? "active" : ""}
                onClick={() => setSetupPlatform("android")}
              >
                <b>Android</b>
                <small>Coming soon</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={setupPlatform === "desktop-unavailable"}
                className={
                  setupPlatform === "desktop-unavailable" ? "active" : ""
                }
                onClick={() => setSetupPlatform("desktop-unavailable")}
              >
                <b>macOS / Linux</b>
                <small>Not available</small>
              </button>
            </div>
            {setupPlatform === "windows" && (
              <div className="connect-setup-panel" role="tabpanel">
                <div className="connect-setup-status available">
                  <span>Available</span>
                  <b>Install Connect+ on Windows</b>
                  <p>
                    Use Windows PowerShell. Complete each step in order and wait
                    for the PowerShell prompt to return before continuing.
                  </p>
                </div>
                <ol className="connect-install-steps">
                  <li>
                    <b>Open Windows PowerShell and clone the project.</b>
                    <code>
                      git clone
                      https://github.com/urnishanth5-source/loyal-app.git
                    </code>
                    <code>cd loyal-app</code>
                  </li>
                  <li>
                    <b>Install Node.js.</b>
                    <code>winget install OpenJS.NodeJS.LTS</code>
                    <p>
                      Enter <strong>Y</strong> if Windows asks you to accept the
                      source agreement.
                    </p>
                  </li>
                  <li>
                    <b>Close PowerShell and open a new PowerShell window.</b>
                  </li>
                  <li>
                    <b>Verify npm and install pnpm.</b>
                    <code>npm.cmd --version</code>
                    <code>npm.cmd install --global pnpm@10.34.3</code>
                    <code>pnpm.cmd --version</code>
                  </li>
                  <li>
                    <b>Open the project and install its packages.</b>
                    <code>cd C:\Users\HP\loyal-app</code>
                    <code>pnpm.cmd install</code>
                    <p>
                      Wait until PowerShell shows{" "}
                      <strong>PS C:\Users\HP\loyal-app&gt;</strong> again.
                    </p>
                  </li>
                  <li>
                    <b>Build the Windows installer.</b>
                    <code>pnpm.cmd connect:dist:win</code>
                    <p>
                      This can take several minutes and download Electron and
                      NSIS files. Keep PowerShell open until it finishes.
                    </p>
                  </li>
                  <li>
                    <b>Open the installer output folder.</b>
                    <code>explorer .\release-connect-plus</code>
                  </li>
                  <li>
                    <b>Install and use Connect+.</b>
                    <p>
                      Run <strong>Perklyn-Connect-Setup-1.0.1.exe</strong>, sign
                      in with your business account, and open Perklyn Connect+
                      whenever you want to use the floating island. You can pin
                      it to the taskbar or create a desktop shortcut.
                    </p>
                  </li>
                </ol>
                <div className="connect-update-steps">
                  <span>Updating Connect+</span>
                  <b>Build and install the latest version</b>
                  <p>Run these commands in PowerShell:</p>
                  <code>cd C:\Users\HP\loyal-app</code>
                  <code>git pull</code>
                  <code>pnpm.cmd install</code>
                  <code>pnpm.cmd connect:dist:win</code>
                  <code>explorer .\release-connect-plus</code>
                  <p>
                    Close the existing Connect+ app, then run the newest
                    Perklyn-Connect-Setup installer from that folder.
                  </p>
                </div>
              </div>
            )}
            {setupPlatform === "android" && (
              <div className="connect-setup-panel" role="tabpanel">
                <div className="connect-setup-status coming-soon">
                  <span>Coming soon</span>
                  <b>Connect+ for Android</b>
                  <p>
                    The Android floating companion is in development. You can
                    continue using the Perklyn web app and the interactive
                    preview while it is being prepared.
                  </p>
                </div>
              </div>
            )}
            {setupPlatform === "desktop-unavailable" && (
              <div className="connect-setup-panel" role="tabpanel">
                <div className="connect-setup-status unavailable">
                  <span>Not available</span>
                  <b>macOS and Linux are not supported</b>
                  <p>
                    Connect+ cannot be installed on macOS or Linux. The Perklyn
                    website remains available, and you can still explore the
                    island preview here.
                  </p>
                </div>
              </div>
            )}
          </div>
          <div className="connect-plus-preview">
            <span>Interactive preview</span>
            <p>Move through the island flows before installing the companion.</p>
            <ConnectIsland
              businessName={businessName}
              customers={customers}
              desktopMode={false}
              features={features}
              onAddCustomer={onAddCustomer}
              onIssueManual={onIssueManual}
              onIssueNfc={onIssueNfc}
              onOpenRfid={onOpenRfid}
            />
          </div>
        </div>
      </section>
    </div>
  )
}
