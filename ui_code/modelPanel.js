  // ---------- 面板 ----------
  let data = { tree: {}, selection: {}, accountsEnabled: 0, accountsTotal: 0 };
  let curProvider = null;
  // 上一次 refresh 看到的 selection.provider。用来区分「curProvider 是跟着 selection 走的」
  // 和「用户刚手动点了别的厂商在浏览」——前者要随 selection 更新，后者不能抢。
  let lastSelProvider = null;

  function ensurePanel() {
    let p = document.getElementById(PANEL_ID);
    if (p) return p;
    p = document.createElement('div');
    p.id = PANEL_ID;
    p.innerHTML = `
      <div class="jh-head">
        <span class="jh-title">Codex Model</span>
      </div>
      <div class="jh-cur">当前 <b class="jh-cur-full">加载中…</b></div>
      <div class="jh-cols">
        <div class="jh-col jh-prov"></div>
        <div class="jh-col jh-mods"><div class="jh-empty">选择左侧厂商</div></div>
      </div>
      <div class="jh-effwrap">
        <div class="jh-efflabel">思考强度</div>
        <div class="jh-effs"><span class="jh-empty">选择模型后显示</span></div>
      </div>`;
    document.body.appendChild(p);
    return p;
  }
