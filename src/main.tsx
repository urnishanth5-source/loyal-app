import React, { lazy, Suspense } from 'react'
import ReactDOM from 'react-dom/client'
import AppChrome from './AppChrome'
import { LoadingProvider } from './loading/PerklynLoading'
import { storefrontPath } from '../supabase/functions/server/storefront_model'
import './index.css'

const pathname = window.location.pathname
const slug = storefrontPath(pathname)
const Storefront = lazy(() => import('./storefront/Storefront'))
const Root = lazy(() => pathname === '/admin' ? import('./AdminPortal') : import('./App'))

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Suspense fallback={slug ? <p className="p-6 text-center text-sm text-slate-700" role="status">Opening store…</p> : null}>
      {slug ? <Storefront slug={slug} /> : <AppChrome><LoadingProvider><Root /></LoadingProvider></AppChrome>}
    </Suspense>
  </React.StrictMode>,
)

if (!slug && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => registration.update())
      .catch((error) => console.error('Unable to register the Perklyn service worker', error))
  })
}
