  // ---------- 劫持输入框右侧的「选择模型」按钮 ----------
  // 官方按钮：button[aria-haspopup="menu"]，文本形如 "aggregate/auto 轻度 无 极低 轻度 中 高 极高 Max Ultra 持续"
  // 类名是哈希不可靠，用「同时含 极低 / 轻度 / 极高」识别
  // 元素是否真的占位可见（隐藏面板里的旧按钮也算 in document，只判 contains 会拿错）
  // ★ 性能：旧实现每调一次要沿祖先链跑 50 次 getComputedStyle（实测 0.1337ms/次），
  // 而 boot() 的 MutationObserver 盯整棵 body、滚动时每帧触发 → 单独把我们自己变成卡顿源。
  // getComputedStyle 会强制样式重算，是滚动热路径上最贵的调用（实测每帧 130 次、全部来自这里）。
  // checkVisibility 是原生实现（0.0033ms/次，快 40 倍），且一次调用就包含祖先与 opacity 判定。
  // 另加 100ms 结果缓存：同一元素在极短时间内的可见性不会变。
  const _visCache = new WeakMap();
  const VIS_TTL = 100;
  // ★ 时间预算闸（profile 定案：checkVisibility 1532ms / 10.2%，是进会话卡顿的头号项）
  // 6 个整树 MutationObserver 在切会话时同时触发，每个都配 querySelectorAll
  // 循环逐元素问可见性 —— 单元素问一次就要整条祖先链的样式。
  //
  // 头一版用「次数」预算（80 次/100ms）完全没拦住，原因是耗时极不均匀：
  //   · 样式已稳定时 checkVisibility 只要 0.0023ms（`_vis_cost.js` 就是这么量的）
  //   · 但切进会话那一刻 DOM 大面积失效，每次调用都强制样式重算，实测 1~5ms
  //   → 80 次 × 平均 2ms = 160ms / 每个 100ms 窗口，等于没限。
  //
  // 所以改成按**实际耗时**封顶：每个 100ms 窗口最多 12ms 花在这里。
  // 不管单次是 0.002ms 还是 5ms，总开销永远压在 12% 以内；
  // 超预算的调用退上次缓存值，没缓存就返回 false（这一轮不写 DOM，
  // 下个窗口预算恢复后会自然补上 —— 面板慢一拍远好过整页卡住）。
  const VIS_MS = 12;
  const VIS_WINDOW = 100;
  let _visWinAt = 0;
  let _visCost = 0;
  function isVisibleEl(el) {
    if (!el || !el.isConnected) return false;
    const now = performance.now();
    const hit = _visCache.get(el);
    if (hit && now - hit.t < VIS_TTL) return hit.v;
    if (now - _visWinAt >= VIS_WINDOW) { _visWinAt = now; _visCost = 0; }
    if (_visCost >= VIS_MS) return hit ? hit.v : false;
    const _t0 = performance.now();
    let v;
    if (typeof el.checkVisibility === 'function') {
      v = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      if (v) {
        const r = el.getBoundingClientRect();
        v = r.width >= 2 && r.height >= 2;
      }
    } else {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) v = false;
      else {
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') v = false;
        else {
          v = true;
          let e = el;
          while (e && e !== document.body) {
            const st = getComputedStyle(e);
            if (st.display === 'none' || st.visibility === 'hidden') { v = false; break; }
            e = e.parentElement;
          }
        }
      }
    }
    _visCost += performance.now() - _t0;
    _visCache.set(el, { t: now, v: v });
    return v;
  }

  function findComposerModelBtn() {
    // 缓存只在「可见」时才算数：新对话页会留着旧对话那套 display:none 的 composer
    const cached = window.__jhBtn;
    if (cached && document.contains(cached) && isVisibleEl(cached)) return cached;
    let b = null;
    const spans = document.querySelectorAll('span[class*="ModelPickerTriggerModelText"]');
    for (let i = 0; i < spans.length; i++) {
      const cb = spans[i].closest('button');
      if (cb && isVisibleEl(cb)) { b = cb; break; }
    }
    if (!b) {
      const cands = document.querySelectorAll('button[aria-haspopup="menu"]');
      for (let i = 0; i < cands.length; i++) {
        if (!isVisibleEl(cands[i])) continue;
        const t = (cands[i].innerText || '').replace(/\s+/g, '');
        if (t.indexOf('轻度') >= 0 || t.indexOf('极高') >= 0 || t.indexOf('极低') >= 0) { b = cands[i]; break; }
      }
    }
    if (b) window.__jhBtn = b;
    return b;
  }

