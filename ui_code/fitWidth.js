  // ---------- 宽度自适应 ----------
  function measureText(text, cls) {
    const sp = document.createElement('span');
    sp.className = cls;
    sp.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;left:-9999px;top:0;';
    sp.textContent = text;
    document.body.appendChild(sp);
    const w = sp.getBoundingClientRect().width;
    sp.remove();
    return w;
  }

  function computeFixedWidth() {
    if (window.__jhW) return window.__jhW;
    const tree = data.tree || {};
    const provs = Object.keys(tree);
    let wProv = 0;
    const mw = [];
    for (let i = 0; i < provs.length; i++) {
      wProv = Math.max(wProv, measureText(provs[i], 'jh-item'));
      const ms = tree[provs[i]] || [];
      for (let j = 0; j < ms.length; j++) mw.push(measureText(dispName(provs[i], ms[j]), 'jh-item'));
    }
    // 模型列宽度取 85 分位（升序），超长的少数名字走省略号 + title，避免整块面板被个别长名撑宽
    mw.sort(function (a, b) { return a - b; });
    let wModel = mw.length ? mw[Math.min(mw.length - 1, Math.floor(mw.length * 0.85))] : 120;
    wModel = Math.min(140, Math.max(120, wModel));
    // 强度栏可换行，宽度只需容下最宽的一颗 chip
    const POOL = ['无', '极低', '轻度', '中', '高', '极高', 'Max', 'Ultra', '关闭', '快速思考 (Low)', '极限推理 (Max)'];
    let wEffLine = 0;
    for (let i = 0; i < POOL.length; i++) wEffLine = Math.max(wEffLine, measureText(POOL[i], 'jh-eff'));
    // 厂商列与模型列等宽（用户要求），超长模型名走 ellipsis + title。
    // 宽度只按厂商标算 —— 按模型名算会把面板撑宽（用户 2026-11-13 m11980 明确要求别加宽）。
    let left = Math.min(300, Math.max(140, Math.ceil(wProv) + 50));
    // 两列间距与 .jh-cols 的 gap 必须一致（现为 8），否则面板右侧会多出空白
    const GAPW = 8;
    let total = left + left + GAPW;
    // 用户 m26635「模型选择面板稍微加宽一下」：内容再窄也至少 392，多出来的均分给两列
    if (total < 392) {
      left = Math.floor((392 - GAPW) / 2);
      total = left + left + GAPW;
    }
    window.__jhW = { left: left, total: total };
    return window.__jhW;
  }

  function fitWidth() {
    const p = document.getElementById(PANEL_ID);
    if (!p) return;
    const w = computeFixedWidth();
    p.style.width = w.total + 'px';
    p.style.setProperty('--jh-lw', w.left + 'px');
  }
