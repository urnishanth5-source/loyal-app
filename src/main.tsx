import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import AppChrome from './AppChrome'
import AdminPortal from './AdminPortal'
import { LoadingProvider } from './loading/PerklynLoading'
import './index.css'

const Root = window.location.pathname === '/admin' ? AdminPortal : App

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppChrome>
      <LoadingProvider><Root /></LoadingProvider>
    </AppChrome>
  </React.StrictMode>,
)

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => registration.update())
      .catch((error) => console.error('Unable to register the Perklyn service worker', error))
  })
}
