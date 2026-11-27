  // ---------- 展示名 ----------
  // qoder/qodercn 的 modelId 是 gfmodel / kmodel_latest 这类内部代号，上游 /v1/models
  // 同时给了 name（GLM-5.3-Flash · x0.1）。只用于显示，请求一律仍发 modelId。
  // 只有「纯小写字母/下划线」这种内部代号才换成上游的人类可读名（gfmodel → GLM-5.3-Flash）。
  // 本来就可读的 id（MiniMax-M3.1-Flash、glm-5.3、deepseek-v4.1-flash）保持原样，别越换越差。
  function isCodename(m) { return /^[a-z][a-z0-9_]*$/.test(String(m)); }

  // raccoon 的 modelId 统一带 sn- 前缀（sn-glm-5-3 / sn-kimi-k3），展示时去掉，请求仍发原 id。
  function stripPrefix(prov, m) {
    if (prov === 'raccoon') return String(m).replace(/^sn-/, '');
    return m;
  }

  function dispName(prov, m) {
    if (prov === 'raccoon') {
      // 上游 name 本来就不含 sn-（GLM-5-3 · x0.75），有就用它，没有才剥前缀。
      const g = (data.labels || {})[prov];
      if (g && g[m]) return g[m];
      return stripPrefix(prov, m);
    }
    if (!isCodename(m)) return m;
    const g = (data.labels || {})[prov];
    if (g && g[m]) return g[m];
    return m;
  }

  // 触发器（输入框右下角）只放名字，去掉上游附的倍率尾巴「 · x0.1」
  function shortName(prov, m) {
    return String(dispName(prov, m)).replace(/\s*·\s*x[\d.]+.*$/, '');
  }

  // /jethub/state 的 badModels[].kind → 人话；until 是秒级时间戳
  const BAD_CN = { rate: '限流中', auth: '凭据失效', balance: '余额不足',
                   context: '上下文超限', server: '上游故障', other: '暂不可用' };
  function badReason(b) {
    let s = BAD_CN[b && b.kind] || '暂不可用';
    const until = Number((b && b.until) || 0);
    if (until > 0) {
      const dt = new Date(until * 1000);
      if (!isNaN(dt.getTime())) {
        const hh = ('0' + dt.getHours()).slice(-2);
        const mm = ('0' + dt.getMinutes()).slice(-2);
        s += '，约 ' + hh + ':' + mm + ' 后自动重试';
      }
    }
    const why = String((b && b.reason) || '').replace(/\s+/g, ' ').trim();
    if (why) s += '\n' + why.slice(0, 160);
    return s;
  }

  function renderModels() {
    const panel = document.getElementById(PANEL_ID);
    const box = panel.querySelector('.jh-mods');
    box.innerHTML = '';
    if (!curProvider) {
      box.innerHTML = '<div class="jh-empty">选择左侧厂商</div>';
      return;
    }
    const models = data.tree[curProvider] || [];
    const cur = data.selection || {};
    const displayOnly = !!(data.displayOnly && data.displayOnly[curProvider]);
    const badMap = {};
    (data.badModels || []).forEach(function (b) {
      if (b && b.full) badMap[String(b.full)] = b;
    });
    models.forEach(function (m) {
      const d = document.createElement('div');
      const isCur = cur.provider === curProvider && cur.model === m;
      const bad = badMap[curProvider + '/' + m];
      d.className = 'jh-item' + (isCur ? ' jh-cur-model' : '') + (displayOnly ? ' jh-dim' : '') + (bad ? ' jh-bad' : '');
      d.textContent = dispName(curProvider, m);
      d.title = displayOnly ? ('gpt ' + m + '（官方模型，仅展示）')
        : (bad ? (curProvider + '/' + m + '\n' + badReason(bad)) : curProvider + '/' + m);
      if (bad) {
        const mk = document.createElement('span');
        mk.className = 'jh-badmark';
        mk.textContent = '!';
        d.appendChild(mk);
      }
      d.addEventListener('click', function () {
        if (displayOnly) {
          panel.querySelector('.jh-cur-full').textContent = 'gpt ' + m + '  ·  仅展示';
          // 底栏已按用户 2026-11-13 m12651 整行删除，提示语不再有落点
          return;
        }
        // 用户 2026-11-13 m14180：点一下模型就自动关面板，不用再点外面
        select(curProvider, m, null, d, true);
      });
      box.appendChild(d);
    });
    if (!models.length) box.innerHTML = '<div class="jh-empty">该厂商暂无模型</div>';
    fitWidth();
  }

  function renderEfforts() {
    const panel = document.getElementById(PANEL_ID);
    const box = panel.querySelector('.jh-effs');
    if (!box) return;
    const cur = data.selection || {};
    if (!cur.provider || !cur.model) {
      box.innerHTML = '<span class="jh-empty">选择模型后显示</span>';
      return;
    }
    const meta = ((data.efforts || {})[cur.provider] || {})[cur.model] || {};
    const list = meta.efforts || [];
    // 上游 118 个模型里有 40 个压根没有 reasoning 字段（buddy/fast-model 等），
    // 这类模型整块强度区都不该出现，否则留下一行「不支持调节」的空壳（用户 m15737）。
    const wrap = panel.querySelector('.jh-effwrap');
    if (wrap) wrap.style.display = list.length ? '' : 'none';
    if (!list.length) {
      box.innerHTML = '';
      setTimeout(fitWidth, 0);
      return;
    }
    const now = cur.effort || meta['default'] || '';
    box.innerHTML = '';
    list.forEach(function (e) {
      const b = document.createElement('div');
      b.className = 'jh-eff' + (now === e.id ? ' jh-on' : '');
      b.textContent = EFF_CN[e.id] || e.name || e.id;
      b.title = e.id;
      b.onclick = function () { select(cur.provider, cur.model, e.id, null); };
      box.appendChild(b);
    });
    fitWidth();
  }

  // closeAfter：选完立刻收起面板（点模型走这条路；点强度不收起，方便连着调）
  function select(provider, model, effort, node, closeAfter) {
    const panel = document.getElementById(PANEL_ID);
    const full = provider + '/' + model;
    panel.querySelector('.jh-cur-full').textContent = full + '  切换中…';
    fetch(API + '/jethub/select', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      // ★ 2026-11-15 用户 m20790：带上当前会话 id，网关只改这个会话的选择，
      // 别的会话保持各自原样（以前是全局一份，换一个等于换全部）。
      body: JSON.stringify({ provider: provider, model: model, effort: effort || '',
        thread: currentUiThread().replace(/^local:/, ''),
        tid: currentUiThread().replace(/^local:/, '') })
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res && res.ok) {
          data.selection = res.selection;
          panel.querySelector('.jh-cur-full').textContent = full;
          renderModels();
          renderEfforts();
          syncTrigger();
          syncTrigger();
          if (node) {
            node.classList.add('jh-flash');
            setTimeout(function () { node.classList.remove('jh-flash'); }, 520);
          }
          // 选成功立刻收起（失败则留着，让人看见「切换失败」）
          if (closeAfter) closePanel();
        } else {
          panel.querySelector('.jh-cur-full').textContent = '切换失败';
        }
      })
      .catch(function (err) {
        const cur = panel.querySelector('.jh-cur-full');
        if (cur) cur.textContent = '切换失败（数据口 ' + API.replace(/^https?:\/\//, '') + '）';
        console.warn('[jethub] select failed:', err && (err.message || err));
      });
  }
