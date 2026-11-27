  // ---------- 同步输入框上显示的模型名 ----------
  // 官方按钮里的文字来自应用自己的 config，跟 selection 不一定一致；选完顺手改掉，看着才不矛盾
  // off/on（raccoon、minimax）、light/extra_high（trae）这几个上游真在用，
  // 之前缺映射会直接把 id 原样显示出来（用户 m15737）。
  var EFF_CN = {default:'Default', none:'None', minimal:'Minimal', low:'Low', medium:'Medium', high:'High',
    xhigh:'X-High', extra_high:'X-High', max:'Max', ultra:'Ultra', off:'Off', on:'On', light:'Light'};
  // 输入框上「该显示什么」的唯一真相源。
  // ★ 巡检和写入必须用同一个函数算：之前巡检拿 data.selection.model（原始 id）去比、
  // 写入却用 shortName()（人类可读名 / 去倍率尾巴），凡是 dispName 会换名字的厂商
  // （raccoon 的 sn- 前缀、上游带 name 的模型）两边永远不相等 —— 巡检每 1.5 秒判一次
  // 「不一致」、每 4 秒重拉一次 state，既白烧请求又一闪一闪地重写文字。
  function triggerLabel(sel) {
    sel = sel || {};
    if (!sel.full) return '';
    return sel.model ? shortName(sel.provider, sel.model) : sel.full;
  }

  function syncTrigger() {
    const sel = data.selection || {};
    const full = sel.full || '';
    if (!full) return;
    const label = triggerLabel(sel);
    // 只改「可见」那套 composer：旧对话页残留的隐藏 composer 也匹配同一选择器
    const spans = document.querySelectorAll('span[class*="ModelPickerTriggerModelText"]');
    for (let i = 0; i < spans.length; i++) {
      if (!isVisibleEl(spans[i])) continue;
      // 直接写 textContent：参与布局，宽度随名字变化；被 React 覆盖后 refresh 会再写回
      if (spans[i].textContent !== label) spans[i].textContent = label;
      if (spans[i].classList.contains('jh-masked')) spans[i].classList.remove('jh-masked');
    }
    // 强度文本不是「一个 span」，而是一个「层叠加滚动视窗」：
    //   span.ModelPickerTriggerEffortViewport   （overflow:hidden, 26px 高）
    //     span.ModelPickerTriggerEffortLayers   （display:grid，9 层叠在同一格里）
    //       span.ModelPickerTriggerEffortText × N（每层一个固定中文名，靠 opacity 切换显隐）
    // React 每次 re-render 都会按 config.toml 重画这 9 层，我们写进去的文字/opacity 会跟它打架
    // （实测同一层 0.4s/1.6s 后仍在，但换个渲染周期就被覆盖）。所以不再跟它抢：
    // 把整个原生视窗藏掉，在旁边加一个自己的 span，内容完全由我们控制。
    syncEffortLabel(sel.effort || '');
  }

  function syncEffortLabel(effort) {
    const cn = EFF_CN[effort] || effort || '';
    const labels = document.querySelectorAll('span[class*="ModelPickerTriggerLabel"]');
    for (let i = 0; i < labels.length; i++) {
      const lab = labels[i];
      const hostBtn = lab.closest('button');
      if (hostBtn && !isVisibleEl(hostBtn)) continue;

      // 原生那套层叠视窗一律隐藏（外层 ComposerFooterLabel 也要藏，否则留 26px 空位）
      const vp = lab.querySelector('span[class*="ModelPickerTriggerEffortViewport"]');
      if (vp) {
        vp.style.setProperty('display', 'none', 'important');
        const outer = vp.closest('span[class*="ComposerFooterLabel"]');
        if (outer && outer !== lab) outer.style.setProperty('display', 'none', 'important');
      }

      // 自己的强度文字
      let mine = lab.querySelector('.jh-efftxt');
      if (!cn) { if (mine) mine.remove(); continue; }
      if (!mine) {
        mine = document.createElement('span');
        mine.className = 'jh-efftxt';
        lab.appendChild(mine);
      }
      if (mine.textContent !== cn) mine.textContent = cn;
    }
  }

  function killShortcutTip() {
    // ★ 性能：这个 observer 也盯整棵 body。切会话时它被触发几百次，
    //   每次都在 kill() 尾部调 findComposerModelBtn() → isVisibleEl 循环。
    //   profile 里这条链吃掉 339.1ms / 22.4% 的 checkVisibility 时间。
    //   Shift+M 提示气泡晚 400ms 收掉完全无感，直接节流。
    let _tipAt = 0;
    const kill = () => {
      const _t = Date.now();
      if (_t - _tipAt < 400) return;
      _tipAt = _t;
      document.querySelectorAll('[class*="Tooltip-"], [role="tooltip"]').forEach(el => {
        const t = el.textContent || '';
        if (t.indexOf('Shift+M') < 0 || t.length >= 60) return;
        // 同样不许碰裹着输入框的容器
        if (el.querySelector('[class*="ComposerLayout"],[contenteditable="true"]')) return;
        el.setAttribute('data-jh-hid', '1');
        el.style.setProperty('display', 'none', 'important');
      });
      const b = findComposerModelBtn();
      if (b && b.getAttribute('aria-describedby')) b.removeAttribute('aria-describedby');
    };
    kill();
    try {
      new MutationObserver(kill).observe(document.body, {childList: true, subtree: true});
      // attributes 不看了：class/style 每秒被 React 改上百次，全树 observer 每次都回调
    } catch (e) {}
    if (!window.__jhTipTimer) window.__jhTipTimer = setInterval(kill, 1500);
  }

  // 带超时的 state 请求。
  // ★ 原来 fetch(API + '/jethub/state') 没有超时：8327 卡住（或正在重启）时 promise 永远
  // 不 resolve，面板就停在上一帧的数据上 —— 用户 m16719「有时候都没刷新比如所选模型」。
  // 超时后走 reject，refresh() 的 catch 会把原因显示出来，至少能让人知道是没读到而不是选错了。
  function getState(timeoutMs) {
    const ac = (typeof AbortController === 'function') ? new AbortController() : null;
    const t = setTimeout(function () { try { ac && ac.abort(); } catch (e) {} }, timeoutMs || 8000);
    const opt = ac ? { signal: ac.signal } : {};
    return fetchRuntime('/jethub/state', opt, true).then(function (r) {
      clearTimeout(t);
      return r.json();
    }, function (e) {
      clearTimeout(t);
      throw e;
    });
  }

  function refresh() {
    const panel = document.getElementById(PANEL_ID);
    return getState(8000)
      .then(function (s) {
        data = s;
        window.__jhData = s;
        _leAt.state = Date.now();
        const sel = s.selection || {};
        if (panel) {
          const cf = panel.querySelector('.jh-cur-full');
          if (cf) cf.textContent = sel.full || '未设置';
        }
        // ★ curProvider 不能只在为空时赋值：selection 在别处（另一个窗口 / 原生选择器 /
        // 网关自动改正已下线的模型）变了，左列还会一直高亮旧厂商、右列列的是旧厂商的模型，
        // 看起来就是「面板没刷新」。这里只要 selection 指向的厂商存在就跟着走；
        // 用户手动点厂商时 curProvider 会被改掉，但下一次 refresh 会重新对齐 —— 这是对的，
        // 因为 selection 才是真相（点厂商只是换浏览列，不改已选模型）。
        alignProviderToSelection(s);
        if (!curProvider) curProvider = Object.keys(s.tree || {})[0] || null;
        renderProviders();
        renderModels();
        renderEfforts();
        syncTrigger();
        return s;
      })
      .catch(function (e) {
        // 读不到时不要把已有列表清空 —— 保留上次数据，只把状态写清楚（旧代码会把模型列
        // 直接换成「Jethub 网关未运行」，一瞬的抖动就让整个面板变空）
        if (!panel) return;
        const cf = panel.querySelector('.jh-cur-full');
        const hadData = !!(data && data.tree && Object.keys(data.tree).length);
        if (cf) cf.textContent = hadData ? '读不到 8327（显示上次数据）' : '读不到 8327';
        if (!hadData) {
          const mods = panel.querySelector('.jh-mods');
          if (mods) mods.innerHTML = '<div class="jh-empty">Jethub 网关未运行：' + String(e).slice(0, 60) + '</div>';
        }
      });
  }

  function placePanel(panel, btn) {
    const M = 8;
    const vw = window.innerWidth, vh = window.innerHeight;
    let r = btn ? btn.getBoundingClientRect() : null;
    // 按钮量不到尺寸就退回视口右下角，绝不让 bottom 把面板顶出屏幕
    if (!r || r.width < 2 || r.height < 2) {
      const w0 = panel.getBoundingClientRect().width || 392;
      r = { top: vh - 56, bottom: vh - 28, left: vw - M - w0, right: vw - M, width: w0, height: 28 };
    }
    panel.style.top = 'auto';
    // 26 → 14：面板底边离触发器按钮再近一点（用户 2026-11-13 m12110「稍微往下一点点」）
    panel.style.bottom = Math.max(M, Math.round(vh - r.top + 14)) + 'px';
    // 用 offsetWidth 而不是 getBoundingClientRect().width：入场动画期间元素带
    // transform:scale(.8)，getBoundingClientRect 返回的是被缩放后的宽度（334×.8≈267），
    // 会让水平居中的结果偏右几十像素。offsetWidth 是布局尺寸，不受 transform 影响。
    const w = panel.offsetWidth || 392;
    // 面板水平居中在「已选模型」触发器按钮的正上方（用户 2026-11-13 m12097）。
    // JH_ANCHOR_DX 是用户 m12128「再往左一点点」的微调量。
    const JH_ANCHOR_DX = -10;
    const cx = (r.left + r.right) / 2 + JH_ANCHOR_DX;
    let leftPx = Math.round(cx - w / 2);
    leftPx = Math.min(Math.max(M, leftPx), Math.max(M, vw - M - w));
    panel.style.left = leftPx + 'px';
    panel.style.right = 'auto';
  }
  function openAt(btn) {
    const panel = ensurePanel();
    // 先让它以 opacity:0 / scale(.8) 真正上屏一次，否则 display:none → block 不会过渡
    panel.classList.remove('jh-closing', 'jh-open');
    panel.style.display = 'block';
    // 用内联样式定起始值：窗口被遮挡时 CSS transition 不会推进，
    // 只靠 class 切换会把面板永远卡在 opacity:0（等于隐形）。
    panel.style.opacity = '0';
    panel.style.transform = 'scale(.8)';
    void panel.offsetWidth;
    placePanel(panel, btn);
    panel.classList.add('jh-open');
    // 窗口不在前台时浏览器会冻结 CSS transition 的时间轴（永远停在 opacity:0），
    // 所以只有页面可见时才走动画；不可见就直接就位，保证面板不会隐形
    var visible = (document.visibilityState === 'visible');
    if (visible) {
      // 清掉内联起始值，交给 CSS transition 从 scale(.8)/opacity0 走到 scale(1)/opacity1
      panel.style.opacity = '';
      panel.style.transform = '';
    } else {
      panel.style.transition = 'none';
      panel.style.opacity = '1';
      panel.style.transform = 'none';
      void panel.offsetWidth;
      panel.style.transition = '';
    }
    refresh();
    // refresh 里 fitWidth 可能改了宽度，重新贴一次
    placePanel(panel, btn);
    // 兜底：页面被遮挡时 CSS transition 不推进（渲染被节流），
    // 面板会永远停在 opacity:0 —— 定时器到点后禁用 transition 直接钉死终值
    clearTimeout(window.__jhOpenT);
    window.__jhOpenT = setTimeout(function () {
      if (!panel.classList.contains('jh-open')) return;
      panel.style.opacity = '1';
      panel.style.transform = 'none';
    }, 220);
    return panel;
  }

  function repositionAll() {
    var p = document.getElementById(PANEL_ID);
    if (p && p.classList.contains('jh-open')) {
      var b = findComposerModelBtn();
      if (b) placePanel(p, b);
    }
    var a = document.getElementById(ACC_ID);
    if (a) {
      var wrap = document.getElementById('jethub-nav-entry');
      var btn = wrap ? (wrap.querySelector('button') || wrap) : null;
      if (btn) {
        var r = btn.getBoundingClientRect();
        a.style.left = '60px';
        a.style.top = Math.max(16, Math.min(r.top, window.innerHeight - 200 - 40)) + 'px';
      }
    }
    var up = document.getElementById(USAGE_ID);
    if (up && up.classList.contains('jh-open')) placeUsage();
  }
  function hookViewport() {
    if (window.__jhViewportHooked) return;
    window.__jhViewportHooked = true;
    var rt = null;
    var onR = function () {
      if (rt) clearTimeout(rt);
      rt = setTimeout(repositionAll, 160);
    };
    window.addEventListener('resize', onR);
    try {
      var mq = window.matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)');
      if (mq && mq.addEventListener) mq.addEventListener('change', onR);
    } catch (e) {}
  }

  function closePanel() {
    const p = document.getElementById(PANEL_ID);
    if (!p || !p.classList.contains('jh-open')) return;
    clearTimeout(window.__jhOpenT);
    p.style.opacity = '';
    p.style.transform = '';
    p.classList.remove('jh-open');
    p.classList.add('jh-closing');
    clearTimeout(window.__jhCloseT);
    // 关闭动效 130ms，比入场更快 —— 关要干脆，开才有「冲」的余地。
    // 用 145 收尾，等退场过渡（.14s）走完再 display:none，否则会硬切。
    window.__jhCloseT = setTimeout(function () {
      p.classList.remove('jh-closing');
      if (!p.classList.contains('jh-open')) p.style.display = '';
    }, 145);
  }
  function togglePanel() {
    const panel = ensurePanel();
    const isOpen = panel.classList.contains('jh-open');
    if (isOpen) {
      closePanel();
      return;
    }
    openAt(findComposerModelBtn());
  }

  // 点面板外任意处关闭；点模型按钮 = 开/关
  function hookGlobalClick() {
    if (window.__jethubGlobalHooked) return;
    window.__jethubGlobalHooked = true;
    document.addEventListener('click', function (e) {
      const t = e.target;
      const btn = findComposerModelBtn();
      const p = document.getElementById(PANEL_ID);
      const inPanel = p && p.contains(t);
      // 模型按钮的开关由 hookComposer 统一处理，这里只负责「点面板外关闭」
      if (p && p.classList.contains('jh-open') && !inPanel) closePanel();
      const acc = document.getElementById(ACC_ID);
      if (acc) {
        const entry = document.getElementById(ENTRY_ID);
        const onEntry = entry && entry.contains(t);
        if (!acc.contains(t) && !onEntry) closeAccounts();
      }
      // 点指标条弹出的用量卡外面 → 收起（点圆圈本身由它自己的 onclick 处理）
      const mp = document.getElementById(MPOP_ID);
      if (mp && mp.classList.contains('jh-open') && !mp.contains(t)) {
        const rg = document.getElementById(METER_ID + '-ring');
        if (!(rg && (rg === t || rg.contains(t)))) closeMeterPop();
      }
      // 点用量面板外面 → 收起
      const up = document.getElementById(USAGE_ID);
      // ★ 关键：面板内部点击会重建 innerHTML，点击目标当场脱离 DOM，
      //   此时 up.contains(t) 是 false，会被误判成「点了外面」而把面板关掉
      //   （实测：月视图点返回后整个面板没了）。
      //   目标已经不在文档里就说明它是面板自己重建掉的，无视。
      const detached = t && !document.contains(t);
      // ★ 判定「这次点击是不是发生在任何入口图标上」不能按 id 查 ——
      //   图标会被重挂替换，点击瞬间 getElementById 可能拿不到，导致跳过条件失效，
      //   表现为「捕获阶段先把面板关掉，处理器再开回来」，怎么点都关不掉（实测反复复现）。
      //   改为按属性判定：只要点在 [data-jh] 上，就整体交给它自己的处理器。
      const onAnyEntry = !!(t && t.closest && t.closest('[data-jh]'));
      if (up && up.classList.contains('jh-open') && !up.contains(t) && !detached && !onAnyEntry) {
        const accp = document.getElementById(ACC_ID);
        const inAcc = accp && accp.contains(t);
        if (!inAcc) closeUsage();
      }
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closePanel(); closeAccounts(); closeMeterPop(); closeUsage(); return; }
      // Ctrl/Cmd + Shift + M：应用原生的「选择推理强度」快捷键 —— 截下来，改开插件面板
      var k = (e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 'm') {
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        var b = findComposerModelBtn();
        if (!b) return;
        var p = document.getElementById(PANEL_ID);
        var isOpen = p && p.classList.contains('jh-open');
        if (isOpen) closePanel(); else openAt(b);
      }
    }, true);
  }
