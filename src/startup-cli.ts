import { startScheduler } from './startup'

// Dev only: Vite owns the web server, so this process exists to own the
// scheduler (and the SQLite writes it makes) without HMR reloading it.
startScheduler()
