import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'

// iOS Safari ignores user-scalable=no for pinch, so cancel the gesture events themselves.
// Non-passive on purpose: preventDefault is a no-op on a passive listener.
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(type, e => e.preventDefault(), { passive: false })
}

// Keep the modal overlay inside the part of the screen the on-screen keyboard leaves
// visible. Coalesce updates with rAF and skip unchanged writes so normal scrolling
// never thrashes root CSS custom properties on mobile browsers.
let lastVvH = null
let lastVvTop = null
let vvFrame = null
const applyVisualViewport = () => {
  vvFrame = null
  const vv = window.visualViewport
  const h = Math.round(vv ? vv.height : window.innerHeight)
  const top = Math.round(vv ? vv.offsetTop : 0)
  const root = document.documentElement.style
  if (h !== lastVvH) {
    lastVvH = h
    root.setProperty('--vv-h', h + 'px')
  }
  if (top !== lastVvTop) {
    lastVvTop = top
    root.setProperty('--vv-top', top + 'px')
  }
}
const scheduleVisualViewport = () => {
  if (vvFrame === null) vvFrame = requestAnimationFrame(applyVisualViewport)
}
applyVisualViewport()
window.addEventListener('resize', scheduleVisualViewport, { passive: true })
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', scheduleVisualViewport, { passive: true })
  window.visualViewport.addEventListener('scroll', scheduleVisualViewport, { passive: true })
}

// Telegram webview: fill the sheet and stop swipe-down from closing it. Every call is
// guarded, so a plain browser (no Telegram object) or an older client (no such method)
// still runs the app.
const configureTelegram = () => {
  const tg = window.Telegram && window.Telegram.WebApp
  if (!tg) return
  for (const [method, args] of [
    ['expand', []], ['disableVerticalSwipes', []],
    ['setBackgroundColor', ['#eeeef2']], ['setHeaderColor', ['#eeeef2']],
  ]) {
    try {
      if (typeof tg[method] === 'function') tg[method](...args)
    } catch {
      // Unsupported on this client version. Nothing to recover.
    }
  }
  // A late SDK load may happen after React is ready. Earlier loads are signalled
  // by App's mount effect so Telegram never exposes an empty root.
  if (document.querySelector('.page')) {
    try { tg.ready?.() } catch { /* older host */ }
  }
}
configureTelegram()
document.getElementById('telegram-sdk')?.addEventListener('load', configureTelegram, { once: true })

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
