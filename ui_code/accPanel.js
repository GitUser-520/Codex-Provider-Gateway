  // ---------- Jet Hub 账号面板 ----------
  const ACC_ID = 'jethub-acc';
  let accData = null;
  let accProvider = null;
  let accHint = null;

  function fmtDate(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function loadAccounts() {
    return fetch(API + '/jethub/accounts', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) { accData = d; return d; });
  }

  var accCredits = null;
  var accClaim = null;
  // 上一次余额的指纹，用于「变了才重画」（定时对账每 30 秒会调一次 loadCredits）
  var accCreditSig = '';

  function fmtNum(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '';
    var s = (Math.round(v * 100) / 100).toString();
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }

  function accCreditOf(a) {
    if (!accCredits || !accCredits.accounts) return null;
    for (var i = 0; i < accCredits.accounts.length; i++) {
      var c = accCredits.accounts[i];
      if (c.id === a.id) return c;
    }
    return null;
  }

  function loadCredits(force) {
    var url = force ? GATEWAY + '/jethub/credits/refresh' : GATEWAY + '/jethub/credits';
    return fetch(url, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        // 余额没变就别重画：定时对账每 30 秒会调一次，不能每次都重建 DOM
        // （重建会把列表滚动位置和正在按的按钮一起冲掉）。
        var sig = JSON.stringify((j.accounts || []).map(function (c) {
          return [c.id, c.total, c.error || ''];
        }));
        var same = sig === accCreditSig;
        accCredits = j;
        accCreditSig = sig;
        if (!same && document.getElementById(ACC_ID)) renderAccounts();
      })
      .catch(function () {});
  }

  // 固定的六个厂商与顺序（用户 2026-11-12 m05347 指定）；没有「全部」那一栏
  const PROVIDER_ORDER = ['buddy', 'loomy', 'raccoon', 'minimax', 'qoder', 'qodercn', 'trae'];

  function accHTML() {
    const d = accData || {};
    const raw = (d.providers || []).filter(function (p) {
      // 只显示模型面板里也有的厂商（用户 2026-11-13 m11541）
      return PROVIDER_ORDER.indexOf(p.name) >= 0;
    });
    const provs = raw.slice().sort(function (a, b) {
      const ia = PROVIDER_ORDER.indexOf(a.name);
      const ib = PROVIDER_ORDER.indexOf(b.name);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    // 不开「全部」：默认落到第一个厂商
    if (!accProvider || !provs.some(function (p) { return p.name === accProvider; })) {
      accProvider = provs.length ? provs[0].name : null;
    }
    const accs = (d.accounts || []).filter(function (a) {
      return !accProvider || a.provider === accProvider;
    });
    const chips = provs.map(function (p) {
      return '<button class="jh-chip' + (accProvider === p.name ? ' jh-chip-on' : '') +
        '" data-p="' + p.name + '">' + p.name + ' <i>' + p.enabled + '/' + p.total + '</i></button>';
    }).join('');
    const cards = accs.map(function (a, i) {
      return '<div class="jh-acc-card">' +
        '<div class="jh-acc-idx">' + (i + 1) + '</div>' +
        '<div class="jh-acc-main">' +
          '<div class="jh-acc-name">' +
            '<span class="jh-dot' + (a.enabled ? ' jh-on' : '') + '"></span>' +
            (a.nickname || a.id) +
            (a.refreshable ? '<em>自动续期</em>' : '') +
          '</div>' +
          '<div class="jh-acc-meta">' + a.provider + ' · 到期 ' + fmtDate(a.expiresAt) + '</div>' +
        '</div>' +
        (function () {
          var c = accCreditOf(a);
          if (!c) return '<div class="jh-acc-credit jh-acc-credit-wait">—</div>';
          if (typeof c.total === 'number') return '<div class="jh-acc-credit"><b>' + fmtNum(c.total) + '</b><i>积分</i></div>';
          // ★ 不再一律显示「无」（用户 m16102「minimax 看不到余额，两个账号只有无」：
          //   一个是 token 被吊销、一个是真为 0，混成同一个「无」等于什么都没说）。
          // 现在按错误性质分三档，并给可点击的「重登」入口 —— 上一档全部是数据态问题，
          // 代码本身没错，用户能做的动作只有重新登录那一个。
          var err = String(c.error || '');
          var kind = 'unknown';
          var label = '无';
          if (/401|403|失效|未登录|NOT_LOGIN|过期|expired/i.test(err)) { kind = 'auth'; label = '失效'; }
          else if (/超时|timeout|ECONN|ETIMEDOUT|网络/i.test(err)) { kind = 'net'; label = '网络'; }
          else if (/业务码|code=\d+|not\s*supported|不支持/i.test(err)) { kind = 'biz'; label = '受限'; }
          else if (err) { kind = 'biz'; label = '失败'; }
          var esc = String(err).replace(/"/g, '&quot;');
          var btn = kind === 'auth'
            ? '<button class="jh-acc-relogin" data-p="' + a.provider + '" title="' + esc + '">重登</button>'
            : '';
          return '<div class="jh-acc-credit jh-acc-credit-err" title="' + esc + '">' +
            (btn || '<b>' + label + '</b>') + '</div>';
        })() +
        '<div class="jh-acc-tag' + (a.enabled ? ' jh-ok' : '') + '">' + (a.enabled ? '已启用' : '已停用') + '</div>' +
      '</div>';
    }).join('') || '<div class="jh-empty">没有账号</div>';
    const ck = d.checkin || {};
    return '' +
      '<div class="jh-acc-head">' +
        '<span class="jh-title">Jet Hub</span>' +
        '<span class="jh-acc-sum">' + (d.enabledCount || 0) + ' / ' + (d.total || 0) + ' 启用 · ' +
          provs.length + ' 个供应商</span>' +
        '<button class="jh-acc-refresh" title="刷新积分">↻</button>' +
      '</div>' +
      '<div class="jh-chips">' + chips + '</div>' +
      '<div class="jh-acc-list">' + cards + '</div>' +
      '<div class="jh-acc-foot">' +
        '<span class="jh-acc-last">' + (accHint ? accHint : (ck.enabled ? '自动签到 ' + (ck.times || []).join(' / ') : '自动签到已关闭')) + '</span>' +
        '<button class="jh-acc-add"' + (accProvider ? '' : ' disabled') +
          ' title="' + (accProvider ? '添加 ' + accProvider + ' 账号' : '先选一个厂商') + '">+</button>' +
        '<button class="jh-acc-claim' + (accClaim && accClaim.cls ? ' ' + accClaim.cls : '') + '"' +
          (accClaim && accClaim.title ? ' title="' + String(accClaim.title).replace(/"/g, '&quot;') + '"' : '') + '>' +
          (accClaim ? accClaim.txt : '一键签到') + '</button>' +
      '</div>';
  }

  function renderAccounts() {
    const p = document.getElementById(ACC_ID);
    if (!p) return;
    p.innerHTML = accHTML();
    const ad = p.querySelector('.jh-acc-add');
    if (ad) ad.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      if (ad.disabled) return;
      addAccount(accProvider, ad);
    });
    const cl = p.querySelector('.jh-acc-claim');
    if (cl) cl.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      if (cl.disabled) return;
      cl.disabled = true; cl.textContent = '签到中…';
      fetch('http://127.0.0.1:8327/jethub/claim?force=1', { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          const s = j.summary || {};
          const txt = '领取 ' + (s.claimed || 0) + ' · 已签 ' + (s.already || 0) + ' · 失败 ' + (s.failed || 0);
          accClaim = {
            txt: txt,
            cls: (s.claimed || 0) > 0 ? 'jh-done' : 'jh-warn',
            title: (j.results || []).filter(function (x) { return x.kind === 'failed'; })
              .map(function (x) { return x.provider + '/' + x.nickname + '：' + x.message; }).join('\n') || '无失败',
          };
          cl.textContent = txt;
          cl.classList.add(accClaim.cls);
          cl.title = accClaim.title;
          accCredits = null;
          fetch('http://127.0.0.1:8327/jethub/credits/refresh', { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (c) { accCredits = c; setTimeout(function () { renderAccounts(); }, 400); })
            .catch(function () { setTimeout(function () { renderAccounts(); }, 400); });
        })
        .catch(function (err) {
          accClaim = { txt: '签到失败', cls: 'jh-warn', title: String(err) };
          cl.textContent = '签到失败';
          cl.classList.add('jh-warn');
          cl.title = String(err);
        })
        .then(function () { cl.disabled = false; });
    });
    const rf = p.querySelector('.jh-acc-refresh');
    if (rf) rf.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      rf.textContent = '…';
      var old = accCredits; accCredits = null;
      fetch('http://127.0.0.1:8327/jethub/credits/refresh', { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) { accCredits = j; renderAccounts(); })
        .catch(function () { accCredits = old; renderAccounts(); });
    });
    // 凭据失效 → 一键重登（复用同一个建号通道：add_account.mjs 按身份键去重，
    // 同一账号重新登录会复用旧 id 与 ref，不会多出一条）。
    const rl = p.querySelectorAll('.jh-acc-relogin');
    for (let i = 0; i < rl.length; i++) {
      rl[i].addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        const prov = this.getAttribute('data-p') || accProvider;
        if (!prov) return;
        this.disabled = true;
        this.textContent = '…';
        addAccount(prov, this);
      });
    }
    const chips = p.querySelectorAll('.jh-chip');    for (let i = 0; i < chips.length; i++) {
      chips[i].addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        accProvider = this.getAttribute('data-p') || null;
        renderAccounts();
      });
    }
  }

  function closeAccounts() {
    const p = document.getElementById(ACC_ID);
    if (!p) return;
    clearTimeout(window.__jhAccT);
    if (document.visibilityState !== 'visible') { p.remove(); return; }
    p.classList.remove('jh-acc-in');
    p.classList.add('jh-acc-out');
    window.__jhAccT = setTimeout(function () { p.remove(); }, 135);
  }

  function openAccounts(btn) {
    const old = document.getElementById(ACC_ID);
    if (old) { closeAccounts(); return; }
    // 两者都从侧栏小图标旁展开，开账号面板就收起用量面板（与 openUsage 里的互斥对称）
    closeUsage();
    const p = document.createElement('div');
    p.id = ACC_ID;
    const r = btn.getBoundingClientRect();
    p.style.left = '60px';
    p.style.top = Math.max(16, Math.min(r.top, window.innerHeight - 200 - 40)) + 'px';
    p.innerHTML = '<div class="jh-acc-loading">读取 Jet Hub…</div>';
    document.body.appendChild(p);
    // 入场：keyframes 自带 from 状态，加上类即播。
    // 页面不可见时动画时间轴会被冻结（computed 卡在 from 帧的 opacity:0），直接钉死终值。
    if (document.visibilityState === 'visible') {
      p.classList.add('jh-acc-in');
    } else {
      p.style.opacity = '1';
      p.style.transform = 'none';
    }
    if (!accCredits) loadCredits();
    loadAccounts().then(renderAccounts).catch(function () {
      const el = document.getElementById(ACC_ID);
      if (el) el.innerHTML = '<div class="jh-acc-loading">读不到 8327（网关没起？）</div>';
    });
    startAccPoll();
  }

  // ★ 账号面板的定时对账（用户 m16853「可」= 同意给余额和指标也套上）。
  // 以前余额和账号列表只在「面板第一次打开」时各拉一次，之后再打开就是老数据：
  // 用户在别处签到了、换了账号、余额被消耗，面板都毫无反应。这里按不同节奏分开刷——
  //   · 账号列表（启用/停用、新增删除）10 秒，变了才重画，避免打断正在点的按钮；
  //   · 余额 30 秒（每次都要真网络，别太密）；
  // 面板关掉就停，不留后台空转。
  function startAccPoll() {
    if (window.__jhAccTimer) return;
    // 第一次对账只记基线、不重画：openAccounts 刚画完，再画一次会白闪一下
    var lastSig = null;
    var n = 0;
    window.__jhAccTimer = setInterval(function () {
      try {
        if (!document.getElementById(ACC_ID)) {          // 面板关了，停表
          clearInterval(window.__jhAccTimer);
          window.__jhAccTimer = null;
          return;
        }
        if (document.visibilityState === 'hidden') return;  // 窗口不可见不烧
        n++;
        loadAccounts().then(function (d) {
          if (!document.getElementById(ACC_ID)) return;
          // 只在「账号集合 / 启用位」真变了时重画：否则每 10 秒重建 DOM，
          // 手指正按在某个按钮上会被换掉，点空。
          var sig = (d.providers || []).map(function (p) {
            return p.name + ':' + (p.accounts || []).map(function (a) {
              return a.id + (a.enabled ? '+' : '-');
            }).join(',');
          }).join('|');
          if (lastSig === null) { lastSig = sig; return; }   // 首轮只记基线
          if (sig !== lastSig) {
            lastSig = sig;
            renderAccounts();
          }
        }).catch(function () {});
        if (n % 3 === 1) loadCredits(false);               // 约 30 秒一次余额
      } catch (e) {}
    }, 10000);
  }

  function toggleAccounts(btn) {
    openAccounts(btn);
  }
