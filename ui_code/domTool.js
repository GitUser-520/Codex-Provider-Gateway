  // ---------- DOM 工具 ----------
  function findRailList() {
    const navs = Array.prototype.slice.call(document.querySelectorAll('nav'));
    // 窄竖条 = 左侧图标栏；宽度可能随版本变（52/56/60），放宽到区间
    for (let i = 0; i < navs.length; i++) {
      const w = Math.round(navs[i].getBoundingClientRect().width);
      if (w >= 40 && w <= 76) {
        let list = navs[i].children[1];
        if (!list || !list.children.length) {
          let best = null;
          for (let k = 0; k < navs[i].children.length; k++) {
            const c = navs[i].children[k];
            if (c.querySelectorAll('button').length >= 2 && (!best || c.querySelectorAll('button').length > best.querySelectorAll('button').length)) best = c;
          }
          list = best;
        }
        if (list && list.children.length) return list;
      }
    }
    return null;
  }

  // 侧栏改版后是文字列表（约 290px），不再是 52px 窄图标栏 —— 两种都支持。
  // ★ 侧栏语言会变：英文是 Plugins，中文是「插件」。硬编码英文会让入口整个挂不上
  //   （用户 m16088 报「面板打不开 / 只剩 gpt」就是这一类：入口没挂，图标点了没反应）。
  var NAV_MARKERS = ['Plugins', '插件', 'Plugins/插件'];

  function isPluginsLabel(s) {
    var t = String(s || '').trim();
    if (!t) return false;
    for (var i = 0; i < NAV_MARKERS.length; i++) if (t === NAV_MARKERS[i]) return true;
    // 侧栏行里有时带角标/计数，允许前缀匹配但要保证很短
    if (t.length <= 12) {
      for (var k = 0; k < NAV_MARKERS.length; k++) if (t.indexOf(NAV_MARKERS[k]) === 0) return true;
    }
    return false;
  }

  function findTextList() {
    var lists = Array.prototype.slice.call(document.querySelectorAll('div[class*="nav-list"]'));
    for (var i = 0; i < lists.length; i++) {
      var t = lists[i].innerText || '';
      if (isPluginsLabel(t) || NAV_MARKERS.some(function (m) { return t.indexOf(m) >= 0; })) {
        if (lists[i].querySelectorAll('button').length >= 1) return lists[i];
      }
    }
    var bs = Array.prototype.slice.call(document.querySelectorAll('button'));
    for (var k = 0; k < bs.length; k++) {
      if (isPluginsLabel(bs[k].innerText) && bs[k].parentElement) return bs[k].parentElement;
    }
    // 最后兜底：任何 nav-list 里按钮 ≥2 个的就当侧栏列表（语言未知时也不能整个失效）
    for (var q = 0; q < lists.length; q++) {
      if (lists[q].querySelectorAll('button').length >= 2) return lists[q];
    }
    return null;
  }

  function mountEntry() {
    if (document.getElementById(ENTRY_ID)) return true;
    if (findRailList()) return mountRailEntry();
    return mountTextEntry();
  }

  // 新版文字侧栏：克隆 Plugins 行，改成 Jet Hub
  function mountTextEntry() {
    var list = findTextList();
    if (!list) return false;
    var refBtn = null;
    var bs = list.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      if (isPluginsLabel(bs[i].innerText)) { refBtn = bs[i]; break; }
    }
    if (!refBtn) refBtn = bs[bs.length - 1];
    if (!refBtn) return false;

    var btn = refBtn.cloneNode(true);
    btn.removeAttribute('data-slot');
    btn.removeAttribute('aria-haspopup');
    btn.removeAttribute('data-state');
    btn.removeAttribute('aria-current');
    btn.removeAttribute('data-sidebar-destination');
    btn.removeAttribute('data-slate-sidebar-peek-area');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Jet Hub');
    btn.setAttribute('title', 'Jet Hub');
    btn.setAttribute('data-jh', '1');

    var svg = btn.querySelector('svg');
    if (svg) { svg.innerHTML = ICON; svg.setAttribute('viewBox', '0 0 20 20'); }

    // 文字标签：Plugins / 插件 -> Jet Hub（侧栏语言可能是中文）
    var labels = Array.prototype.slice.call(btn.querySelectorAll('span'));
    for (var j = 0; j < labels.length; j++) {
      if (isPluginsLabel(labels[j].textContent)) {
        labels[j].textContent = 'Jet Hub';
        break;
      }
    }

    var wrap = document.createElement('div');
    wrap.id = ENTRY_ID;

    wrap.appendChild(btn);

    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      // Jet Hub 的图标只管 Jet Hub 自己的账号面板，不借给别的面板用
      toggleAccounts(btn);
    });

    if (refBtn.parentNode) refBtn.parentNode.insertBefore(wrap, refBtn.nextSibling);
    else list.appendChild(wrap);
    mountCtxEntry(list, refBtn);
    return true;
  }

  function mountRailEntry() {
    const list = findRailList();
    if (!list) return false;

    const ref = list.lastElementChild;
    const refBtn = ref ? (ref.querySelector ? (ref.querySelector('button') || (ref.tagName === 'BUTTON' ? ref : null)) : null) : null;
    if (!refBtn) return false;

    const btn = refBtn.cloneNode(true);
    btn.removeAttribute('data-slot');
    btn.removeAttribute('aria-haspopup');
    btn.removeAttribute('data-state');
    btn.removeAttribute('aria-current');
    btn.removeAttribute('data-sidebar-destination');
    btn.removeAttribute('data-slate-sidebar-peek-area');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Jet Hub');
    btn.setAttribute('title', 'Jet Hub');
    btn.setAttribute('data-jh', '1');

    const svg = btn.querySelector('svg');
    if (svg) {
      svg.innerHTML = ICON;
      svg.setAttribute('viewBox', '0 0 20 20');
    }

    const wrap = document.createElement('div');
    wrap.id = ENTRY_ID;
    wrap.className = ref.className || 'flex shrink-0 items-center browser:w-full';
    wrap.appendChild(btn);

    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      // Jet Hub 的图标只管 Jet Hub 自己的账号面板，不借给别的面板用
      toggleAccounts(btn);
    });

    // 插到「...」之前 —— 图标整体上移一位，把三个点顶到最下面
    if (ref && ref.parentNode === list) list.insertBefore(wrap, ref);
    else list.appendChild(wrap);
    mountCtxEntry(list, ref);
    return true;
  }

  // context（用量）面板的独立侧栏图标：克隆 Jet Hub 那个按钮的样式，
  // 只换 id / aria-label / 图标 / 点击行为。
  function mountCtxEntry(list, ref) {
    if (document.getElementById(CTX_ENTRY_ID)) return true;
    var host = document.getElementById(ENTRY_ID);
    var src = host ? host.querySelector('button') : null;
    if (!src) return false;
    var btn = src.cloneNode(true);
    btn.removeAttribute('data-slot');
    btn.removeAttribute('aria-haspopup');
    btn.removeAttribute('data-state');
    btn.removeAttribute('aria-current');
    btn.removeAttribute('data-sidebar-destination');
    btn.removeAttribute('data-slate-sidebar-peek-area');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', '用量');
    btn.setAttribute('title', '用量');
    btn.setAttribute('data-jh', 'ctx');
    var svg = btn.querySelector('svg');
    if (svg) {
      svg.innerHTML = CTX_ICON;
      svg.setAttribute('viewBox', '0 0 20 20');
      svg.setAttribute('fill', 'none');
    }
    var wrap = document.createElement('div');
    wrap.id = CTX_ENTRY_ID;
    wrap.className = host.className || '';
    wrap.appendChild(btn);
    if (!btn.__jhCtxBound) {
      btn.__jhCtxBound = true;
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        // 外部监听已跳过本图标，这里独占开关权：开着就关，关着就开。
        // 判断直接看 DOM 的 class，不绕任何辅助函数（之前经 uOpen() 判断会失效）。
        // 用 classList.toggle 一步完成，不在点击里做「先读后写」——
        // 之前读 isOpen 会拿到错误值（点击派发过程中元素状态被别的监听改过），
        // 导致永远走 openUsage 分支，表现就是「只能开、关不掉」。
        var el = document.getElementById(USAGE_ID);
        if (!el) { openUsage(); return; }
        // 用显式意图位决定开关，绝不依赖「先读 class 再写」——
        // 面板渲染链里有好几处会碰 class，读到的值不可靠，这就是之前「只能开不能关」的根因。
        var wantOpen = !window.__jhUsageWantOpen;
        window.__jhUsageWantOpen = wantOpen;
        if (wantOpen) {
          el.style.display = '';
          openUsage();
        } else {
          closeUsage();
        }
      });
    }
    // 紧跟 Jet Hub 图标后面
    if (host && host.parentNode) host.parentNode.insertBefore(wrap, host.nextSibling);
    else if (ref && ref.parentNode === list) list.insertBefore(wrap, ref);
    else list.appendChild(wrap);
    return true;
  }

