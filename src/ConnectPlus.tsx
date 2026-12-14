import { FormEvent, useEffect, useMemo, useState } from "react"

type ConnectCustomer = {
  id: number
  name: string
  phone: string
  points: number
}

type IslandView = "home" | "add" | "issue" | "manual" | "nfc" | "rfid"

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
  onAddCustomer,
  onIssueManual,
  onIssueNfc,
  onOpenRfid,
}: {
  businessName: string
  customers: ConnectCustomer[]
  desktopMode: boolean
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
                {busy ? "Adding…" : "Add customer"}
              </button>
            </form>
          )}
          {view === "issue" && (
            <div className="connect-issue-options">
              <button type="button" onClick={() => setView("manual")}>
                <b>Manual</b>
                <small>Search customer and add points</small>
              </button>
              <button type="button" onClick={() => setView("nfc")}>
                <b>NFC</b>
                <small>Issue with an activated card</small>
              </button>
              <button type="button" onClick={() => setView("rfid")}>
                <b>RFID</b>
                <small>Activate, scan and issue</small>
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
              <button disabled={busy || !customerId} type="submit">
                {busy ? "Issuing…" : "Issue points"}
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
              <button disabled={busy} type="submit">
                {busy ? "Creating…" : "Issue for 5 minutes"}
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
              <button type="button" onClick={onOpenRfid}>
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
  onClose,
  onAddCustomer,
  onIssueManual,
  onIssueNfc,
  onOpenRfid,
}: {
  businessName: string
  customers: ConnectCustomer[]
  desktopMode?: boolean
  onClose: () => void
  onAddCustomer: (name: string, phone: string) => Promise<void>
  onIssueManual: (customerId: number, points: number) => Promise<void>
  onIssueNfc: (points: number, reason: string) => Promise<void>
  onOpenRfid: () => void
}) {
  const platform = getPlatform()
  const supported = platform === "windows" || platform === "android"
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
            <div className={`connect-platform-status ${supported ? "ready" : "blocked"}`}>
              <span>{supported ? "Device detected" : "Unavailable"}</span>
              <b>
                {platform === "windows"
                  ? "Windows is supported"
                  : platform === "android"
                    ? "Android tablet detected"
                    : "Not available for your device"}
              </b>
              <p>
                {platform === "windows"
                  ? "Install the Windows companion to keep this island above other apps."
                  : platform === "android"
                    ? "The Android companion requires Display over other apps permission."
                    : "Connect+ is not available on macOS or Linux. You can still use the preview here."}
              </p>
            </div>
            <div className="connect-plus-steps">
              <b>How Connect+ works</b>
              <ol>
                <li>Sign in with your Perklyn business account.</li>
                <li>Open Connect+ and keep the companion running.</li>
                <li>Use the draggable island above your other software.</li>
              </ol>
            </div>
            {platform === "windows" ? (
              <div className="connect-plus-install">
                <b>Windows companion</b>
                <p>
                  Build the installer on Windows with the included Connect+
                  desktop package, then sign in using your normal Perklyn account.
                </p>
                <code>pnpm connect:dist:win</code>
              </div>
            ) : platform === "android" ? (
              <div className="connect-plus-install">
                <b>Android tablet</b>
                <p>
                  Use the preview now. System-wide floating requires a native
                  Android companion with overlay permission and is not provided by
                  the browser/PWA.
                </p>
              </div>
            ) : null}
          </div>
          <div className="connect-plus-preview">
            <span>Interactive preview</span>
            <p>Move through the island flows before installing the companion.</p>
            <ConnectIsland
              businessName={businessName}
              customers={customers}
              desktopMode={false}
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
