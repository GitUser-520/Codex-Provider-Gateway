// 把 jethub_panel.js 注入到 ChatGPT 桌面版页面（CDP）
// 用法: node inject_jethub.js [--port 9333] [--wait 40]
const http = require('http');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
function argOf(name, dflt) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const PORT = parseInt(argOf('--port', '9333'), 10);
const WAIT_SEC = parseInt(argOf('--wait', '40'), 10);
const SCRIPT_PATH = argOf('--script', path.join(__dirname, 'jethub_panel.js'));

function getJSON(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: pathname, timeout: 4000 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad json: ' + d.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function evaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('cdp timeout')); }, 25000);

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: ++id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true }
      }));
    });
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === id) {
        clearTimeout(timer);
        try { ws.close(); } catch (e) {}
        const r = m.result;
        if (r && r.exceptionDetails) {
          reject(new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || JSON.stringify(r.exceptionDetails)));
        } else {
          resolve(r && r.result ? r.result.value : null);
        }
      }
    });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(String(e))); });
  });
}

(async () => {
  const deadline = Date.now() + WAIT_SEC * 1000;
  let target = null;
  while (Date.now() < deadline) {
    try {
      const list = await getJSON('/json/list');
      target = (list || []).find((t) => t.type === 'page' && /app:\/\/|index\.html/.test(t.url || ''))
        || (list || []).find((t) => t.type === 'page');
      if (target) break;
    } catch (e) { /* 调试端口还没起来 */ }
    await sleep(1200);
  }
  if (!target) {
    console.log(JSON.stringify({ ok: false, error: 'no page target on port ' + PORT }));
    process.exit(2);
  }

  const src = fs.readFileSync(SCRIPT_PATH, 'utf8');
  try {
    const r = await evaluate(target.webSocketDebuggerUrl, src);
    console.log(JSON.stringify({ ok: true, result: r, url: target.url, script: path.basename(SCRIPT_PATH) }));
    process.exit(0);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
    process.exit(3);
  }
})();
