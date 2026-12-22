import { resolve } from 'node:path'
import { json } from 'node:stream/consumers'
import { createServer } from 'vite'
import { DEFAULT_CONFIG, publicConfig } from '../dist/server/config.js'
import { libraryResults } from '../dist/server/results-view.js'
import { titleFiles } from '../dist/server/title-files.js'
import { sampleLibrary } from '../dist/tests/support/sample-library.js'

const config = publicConfig({
  ...DEFAULT_CONFIG,
  sonarr_url: 'http://sonarr.invalid',
  sonarr_key: 'demo',
  sonarr_category: 'anime',
  qbittorrent_url: 'http://qbit.invalid',
  qbittorrent_user: 'demo',
  qbittorrent_pass: 'demo',
  download_mode: 'torrent_only',
})
const lastRun = new Date().toISOString()
const status = {
  results_revision: lastRun,
  last_run: lastRun,
  running: false,
  progress: 0,
  total: 0,
  message: 'Idle',
  source_errors: {},
  next_check: null,
  webhook_scan: { queued: false, due_at: null, sources: [] },
  active_downloads: { count: 0, revision: '1', finished: '1' },
  active_download_job_id: null,
}
const freeBytes = 286 * 1024 ** 3
const responses = new Map(
  Object.entries({
    '/api/auth/status': { setup_required: false, authenticated: true, username: 'Demo' },
    '/api/config': config,
    '/api/status': status,
    '/api/results': { results: libraryResults(sampleLibrary), results_revision: lastRun, last_run: lastRun },
    '/api/downloads': { ok: true, downloads: {} },
    '/api/download-space': { ok: true, locations: [{ label: 'qBittorrent', free_bytes: freeBytes }] },
    '/api/downloads/cancelable': { ok: true, items: [] },
    '/api/history': { scans: [] },
    '/api/logs': { lines: [], total: 0, last_id: 0 },
    '/api/update/status': { available: false, supported: false },
  }),
)

function samplePreflight({ selections }) {
  const releases = selections.map(({ key, release }) => sampleLibrary.find(item => item.key === key).releases[release])
  const bytes = releases.reduce((total, release) => total + release.size, 0)
  return {
    ok: true,
    plan_id: 'sample',
    expires_in: 300,
    mode: 'torrent_only',
    selection_count: selections.length,
    units: [],
    new_torrents: releases.length,
    new_nzbs: 0,
    existing_units: 0,
    blocked: [],
    requires_whole_ack: false,
    requires_space_ack: false,
    total_new_bytes: bytes,
    unknown_bytes: 0,
    approximate_bytes: false,
    disk_space: [
      {
        client: 'qbittorrent',
        label: 'qBittorrent',
        path: null,
        categories: ['anime'],
        required_bytes: bytes,
        unknown_units: 0,
        free_bytes: freeBytes,
        sufficient: true,
        reason: 'Sample library. Downloads are disabled.',
      },
    ],
  }
}

function readSample(path) {
  const files = path.match(/^\/api\/titles\/([^/]+)\/files$/)
  if (files) return titleFiles(sampleLibrary, decodeURIComponent(files[1]), lastRun)
  return responses.get(path)
}

const sample = {
  name: 'sample-library',
  configureServer(server) {
    server.middlewares.use('/api', async (req, res) => {
      const path = new URL(req.originalUrl, 'http://localhost').pathname
      if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const ping = () => res.write('event: status\ndata: ' + JSON.stringify(status) + '\n\n')
        ping()
        const timer = setInterval(ping, 10000)
        res.on('close', () => clearInterval(timer))
        return
      }
      const body =
        req.method === 'POST' && path === '/api/download_bulk/preflight'
          ? await json(req)
              .then(samplePreflight)
              .catch(() => null)
          : req.method === 'GET' && readSample(path)
      res.writeHead(body ? 200 : 403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body || { error: 'This action is unavailable in the local sample library.' }))
    })
  },
}

const server = await createServer({
  root: import.meta.dirname,
  plugins: [sample],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: { allow: [import.meta.dirname, resolve(import.meta.dirname, '../shared')] },
  },
})
await server.listen()
server.printUrls()
