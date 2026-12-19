import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { afterMinimum, estimatedProgress } from "./progress"

type Operation = { label: string; started: number; ready: boolean }
type Finish = (outcome?: "success" | "failure" | "cancelled") => void
type Scope = "screen" | "sync"
type Start = (scope: Scope, label: string, delay?: number) => Finish
const LoadingContext = createContext<Start>(() => () => {})

function BrandDrawing() {
  const id = useId()
  const logoGuide = "M130 15 C119 19 118 31 108 36 L92 43 Q83 49 95 57 L112 65 Q122 72 128 86 Q133 93 139 82 L149 66 L166 56 Q178 49 165 43 L150 35 Q141 30 137 19 Q134 12 130 15"
  const word = "M34 147 Q42 133 48 109 M40 119 C63 101 81 107 73 121 Q66 132 46 131 M72 140 C82 139 93 132 87 129 C80 125 72 140 78 146 Q85 150 96 139 L103 129 Q97 142 96 146 Q103 128 109 130 Q108 137 117 133 M112 147 Q121 123 129 110 M117 138 Q126 138 134 130 M119 138 Q124 153 140 143 L147 129 Q140 147 148 146 Q158 142 164 130 L148 161 Q143 172 136 166 Q132 159 150 152 L175 141 M173 145 Q176 136 181 130 L176 145 Q189 126 195 131 Q200 134 193 142 Q189 151 204 144 L226 137"
  const pen = <><path d="m0 0 3-9 17-19 6 5L9-4z" fill="#eee8d7" stroke="#080808" strokeWidth="1" /><path d="m0 0 3-9 6 5z" fill="#61d7c4" /></>
  return (
    <svg viewBox="0 0 260 178" aria-hidden="true" className="w-[min(19rem,78vw)] overflow-visible">
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="260" height="178">
          <path d={logoGuide} pathLength={1} fill="none" stroke="white" strokeWidth="28" strokeLinecap="round"
            className="motion-safe:animate-[perklyn-write_1.1s_ease-out_both]" />
          <rect x="78" y="2" width="104" height="98" fill="white" className="motion-safe:animate-[perklyn-logo-finish_250ms_ease-out_900ms_both]" />
        </mask>
      </defs>
      <path d="M130 24 Q138 42 159 50 Q138 59 130 79 Q122 59 101 50 Q122 42 130 24Z" fill="none" stroke="#69e6d2" strokeWidth="4" mask={`url(#${id})`} />
      <image href="/perklyn-logo.svg" x="78" y="2" width="104" height="98" mask={`url(#${id})`} />
      <path d={word} pathLength={1} fill="none" stroke="#f8f6f1" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round"
        className="motion-safe:animate-[perklyn-write_1.45s_ease-out_1.1s_both]" />
      <g className="hidden motion-safe:block motion-safe:animate-[perklyn-pen_1.1s_ease-out_forwards]"
        style={{ offsetPath: `path('${logoGuide}')`, offsetRotate: "0deg", offsetAnchor: "0px 0px" }}>{pen}</g>
      <g className="hidden opacity-0 motion-safe:block motion-safe:animate-[perklyn-pen_1.45s_ease-out_1.1s_forwards]"
        style={{ offsetPath: `path('${word}')`, offsetRotate: "0deg", offsetAnchor: "0px 0px" }}>{pen}</g>
    </svg>
  )
}

export function PerklynLoader({ variant, label, started, ready = false, progress }: {
  variant: "screen" | "sync" | "inline"; label: string; started?: number; ready?: boolean; progress?: number
}) {
  const [mountedAt] = useState(() => performance.now())
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 180)
    return () => window.clearInterval(timer)
  }, [])
  const elapsed = now - (started ?? mountedAt)
  const number = ready ? 100 : progress === undefined ? estimatedProgress(elapsed) : Math.max(0, Math.min(99, Math.round(progress)))
  const percent = <span aria-hidden="true" className="whitespace-nowrap font-mono tabular-nums">{number}%{progress === undefined && !ready ? " est." : ""}</span>
  if (variant === "screen") return (
    <div className="fixed inset-0 z-[2147483647] grid place-items-center bg-[#080808] text-[#f8f6f1]">
      <span className="sr-only">Perklyn</span>
      <BrandDrawing />
      <div className="absolute right-[max(1.25rem,env(safe-area-inset-right))] bottom-[max(1.25rem,env(safe-area-inset-bottom))] text-right">
        <div className="text-3xl font-semibold sm:text-5xl">{percent}</div>
        <p role="status" className="mt-2 text-sm text-[#e0ddd6]">{elapsed >= 10_000 && !ready ? `${label} · Taking longer than usual` : label}</p>
      </div>
    </div>
  )
  return (
    <span className={variant === "sync"
      ? "pointer-events-none fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(env(safe-area-inset-bottom)+6rem)] z-[140] inline-flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-2 rounded-full bg-[#080808] px-4 py-2 text-sm font-semibold text-[#f8f6f1] shadow-md"
      : "inline-flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold"}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-[#55ceba] motion-safe:animate-pulse" />
      <span role={variant === "inline" ? "status" : undefined}>{elapsed >= 10_000 && !ready ? `${label} · Taking longer than usual` : label}</span>
      {percent}
    </span>
  )
}

export function LoadingProvider({ children }: { children: ReactNode }) {
  const [tasks, setTasks] = useState<Record<number, Operation & { scope: Scope }>>({})
  const next = useRef(0)
  const returnFocus = useRef<HTMLElement | null>(null)
  const showingScreen = useRef(false)
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  useEffect(() => () => { timers.current.forEach(clearTimeout); timers.current.clear() }, [])
  const start = useCallback<Start>((scope, label, delay = scope === "screen" ? 175 : 400) => {
    const id = ++next.current
    const started = performance.now()
    let visible = delay === 0
    let finished = false
    const publish = () => {
      if (scope === "screen" && !showingScreen.current) {
        showingScreen.current = true
        returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      }
      visible = true
      setTasks((current) => ({ ...current, [id]: { label, scope, started, ready: false } }))
    }
    const remove = () => {
      timers.current.delete(id)
      setTasks((current) => {
        if (!(id in current)) return current
        const copy = { ...current }
        delete copy[id]
        return copy
      })
    }
    if (visible) publish()
    else timers.current.set(id, setTimeout(publish, delay))
    return (outcome = "cancelled") => {
      if (finished) return
      finished = true
      clearTimeout(timers.current.get(id))
      if (visible && outcome === "success") {
        setTasks((current) => current[id] ? { ...current, [id]: { ...current[id], ready: true } } : current)
        timers.current.set(id, setTimeout(remove, 100))
      } else remove()
    }
  }, [])
  const operations = Object.values(tasks)
  const screen = operations.find((item) => item.scope === "screen" && !item.ready) ?? operations.find((item) => item.scope === "screen")
  const sync = operations.filter((item) => item.scope === "sync")
  const blocking = Boolean(screen)
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!blocking) {
      showingScreen.current = false
      return
    }
    const focused = returnFocus.current
    const overflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = overflow
      requestAnimationFrame(() => {
        if (content.current?.inert) return
        if (focused?.isConnected && !focused.matches(":disabled")) focused.focus({ preventScroll: true })
        else {
          const heading = content.current?.querySelector<HTMLElement>("main h1, .dashboard-main .page-title, .admin-hero h1, main")
          if (heading) {
            if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1
            heading.focus({ preventScroll: true })
          }
        }
      })
    }
  }, [blocking])
  const syncStart = sync.length ? Math.min(...sync.map((item) => item.started)) : 0
  return (
    <LoadingContext.Provider value={start}>
      <div ref={content} className="contents" inert={blocking} aria-busy={blocking || undefined}>{children}</div>
      {screen ? <PerklynLoader variant="screen" {...screen} /> : sync.length > 0 &&
        <PerklynLoader variant="sync" label="Syncing" started={syncStart} ready={sync.every((item) => item.ready)} />}
    </LoadingContext.Provider>
  )
}

export const useLoading = () => useContext(LoadingContext)

export function useScreenLoading(active: boolean, label: string, delay = 175, success = false) {
  const start = useLoading()
  const finish = useRef<Finish | undefined>(undefined)
  useLayoutEffect(() => {
    if (active) finish.current ??= start("screen", label, delay)
    else {
      finish.current?.(success ? "success" : "cancelled")
      finish.current = undefined
    }
  }, [active, start, label, delay, success])
  useLayoutEffect(() => () => {
    finish.current?.("cancelled")
    finish.current = undefined
  }, [])
}

export function useForegroundOperation() {
  const start = useLoading()
  const current = useRef<AbortController | null>(null)
  useEffect(() => () => current.current?.abort(), [])
  return useMemo(() => ({
    async run<T>(label: string, minimum: number, work: (signal: AbortSignal) => Promise<T>, commit: (data: T) => void) {
      if (current.current) return false
      const controller = new AbortController()
      current.current = controller
      const finish = start("screen", label, minimum ? 0 : 175)
      try {
        const result = await afterMinimum(Promise.resolve().then(() => work(controller.signal)), minimum, controller.signal)
        if (controller.signal.aborted) return false
        finish("success")
        commit(result)
        return true
      } catch (error) {
        finish(controller.signal.aborted ? "cancelled" : "failure")
        if (controller.signal.aborted) return false
        throw error
      } finally {
        if (current.current === controller) current.current = null
      }
    },
  }), [start])
}

export function InlineLoading({ label }: { label: string }) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 200)
    return () => clearTimeout(timer)
  }, [])
  return visible ? <PerklynLoader variant="inline" label={label} /> : <span role="status">{label}</span>
}
