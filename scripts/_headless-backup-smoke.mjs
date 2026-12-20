import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

async function poll(fn) {
  const stop = Date.now() + 12_000
  do {
    try {
      const value = await fn()
      if (value) return value
    } catch { /* wait for the local process or page */ }
    await sleep(100)
  } while (Date.now() < stop)
  throw new Error('isolated browser did not report the expected fixture')
}

export async function smokeBrowser(binary, url, token, fetcher = fetch) {
  const root = join(process.cwd(), 'dev-data')
  await mkdir(root, { recursive: true })
  const profile = await mkdtemp(join(root, 'browser-smoke-'))
  const browser = spawn(binary, [
    '--headless', '--disable-gpu', '--disable-background-networking', '--disable-sync',
    '--disable-extensions', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' })
  let websocket
  try {
    const port = Number(await poll(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf-8')).split('\n')[0]))
    const target = await poll(async () => (await (await fetcher('http://127.0.0.1:' + port + '/json/list')).json())
      .find((row) => row.type === 'page')?.webSocketDebuggerUrl)
    websocket = new WebSocket(target)
    const pending = new Map()
    let seq = 0
    await once(websocket, 'open')
    websocket.addEventListener('message', (e) => {
      const reply = JSON.parse(e.data)
      const command = pending.get(reply.id)
      if (!command) return
      pending.delete(reply.id)
      if (reply.error) command.reject(new Error(reply.error.message))
      else command.resolve(reply.result)
    })
    function call(method, params = {}) {
      const id = ++seq
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
      websocket.send(JSON.stringify({ id, method, params }))
      return Promise.race([result, sleep(15000, false, { ref: false }).then(() => {
        pending.delete(id)
        throw new Error(method + ' did not complete')
      })])
    }
    await call('Page.enable')
    await call('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try {sessionStorage.setItem("site_access_token",' + JSON.stringify(token) + ')} catch {}',
    })
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 })
      await call('Page.navigate', { url: new URL('/backup', url).href })
      const snapshot = await poll(async () => (await call('Runtime.evaluate', {
        expression: '(document.body.innerText.includes("已核验副本") && document.body.innerText.includes("应用策略")) ? { innerWidth: innerWidth, visible: document.body.innerText.includes("备份与容灾"), width: document.documentElement.clientWidth, pageWidth: document.documentElement.scrollWidth } : null',
        returnByValue: true,
      })).result?.value)
      assert.equal(snapshot.visible, true)
      assert.equal(snapshot.pageWidth, snapshot.width, 'backup dashboard must not scroll horizontally')
      assert.equal(snapshot.innerWidth, width)
      await call('Runtime.evaluate', {
        expression: 'document.querySelector("details > summary")?.click();',
      })
      const expanded = await call('Runtime.evaluate', {
        expression: 'document.querySelector("details")?.open',
        returnByValue: true,
      })
      assert.equal(expanded.result.value, true)
      console.log('Local backup dashboard verified: ' + width + 'x' + height)
    }
  } finally {
    if (websocket?.readyState === WebSocket.OPEN) {
      const closed = once(websocket, 'close')
      websocket.send(JSON.stringify({ id: 99999, method: 'Browser.close' }))
      await Promise.race([closed, sleep(2000)]).catch(() => {})
    }
    websocket?.close()
    if (browser.exitCode === null) {
      browser.kill()
      await Promise.race([once(browser, 'close'), sleep(2500)]).catch(() => {})
    }
    browser.unref()
    const [parent, target] = await Promise.all([realpath(root), realpath(profile)]).catch(() => [])
    if (parent && target && target.startsWith(parent + sep + 'browser-smoke-')) {
      await rm(target, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }
}
