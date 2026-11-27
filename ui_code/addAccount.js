  // ---------- 添加账号 ----------
  var addPollTimer = null;
  function jhHint(msg, reopenFor) {
    // 模型面板底栏已删除（用户 2026-11-13 m12651），提示只写账号面板的 .jh-acc-last
    var acc = document.getElementById(ACC_ID);
    if (acc) {
      var last = acc.querySelector('.jh-acc-last');
      if (last) {
        last.textContent = '';
        last.appendChild(document.createTextNode(msg + ' '));
        if (reopenFor) {
          var a = document.createElement('a');
          a.className = 'jh-reopen';
          a.textContent = '重开';
          a.href = 'javascript:void(0)';
          a.addEventListener('click', function (ev) {
            ev.preventDefault(); ev.stopPropagation();
            fetch(GATEWAY + '/jethub/open?provider=' + encodeURIComponent(reopenFor))
              .then(function () { jhHint('已重新打开浏览器', reopenFor); })
              .catch(function () {});
          });
          last.appendChild(a);
        }
      }
    }
    accHint = msg + (reopenFor ? ' 重开' : '');
  }
  function addAccount(provider, btn) {
    if (btn) btn.disabled = true;
    jhHint('正在申请 ' + provider + ' 登录地址…');
    fetch(GATEWAY + '/jethub/create?provider=' + encodeURIComponent(provider), { method: 'POST' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (btn) btn.disabled = false;
        if (!j || !j.ok) { jhHint(j && j.error ? j.error : '添加失败'); return; }
        jhHint('正在生成登录地址…');
        pollLogin(provider, null);
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        jhHint('请求失败：' + (e && e.message ? e.message : e));
      });
  }
  function pollLogin(provider, win) {
    if (addPollTimer) clearInterval(addPollTimer);
    var deadline = Date.now() + 5 * 60 * 1000;
    var opened = !!win;
    addPollTimer = setInterval(function () {
      if (Date.now() > deadline) { clearInterval(addPollTimer); addPollTimer = null; jhHint('登录超时，请重试'); return; }
      fetch(GATEWAY + '/jethub/login-poll?provider=' + encodeURIComponent(provider))
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j) return;
          if (!opened && j.url) {
            opened = true;
            jhHint('已在浏览器打开登录页，登录完成后自动刷新', provider);
            return;
          }
          if (j.state === 'done') {
            clearInterval(addPollTimer); addPollTimer = null;
            jhHint('已添加：' + ((j.account && j.account.nickname) || provider));
            if (win && !win.closed) try { win.close(); } catch (e) {}
            refresh(true);
          } else if (j.state === 'error') {
            clearInterval(addPollTimer); addPollTimer = null;
            jhHint('登录失败：' + (j.error || '未知原因'));
          }
        })
        .catch(function () {});
    }, 1500);
  }

  // 让左列高亮的厂商对齐到 selection（唯一的真相）。
  // ★ 只在「selection 的厂商变了」时抢回控制权：用户刚手动点了别的厂商在看列表，
  // 那是浏览行为不该被打断；一旦 selection 真的换了厂商，浏览态就作废。
  function alignProviderToSelection(s) {
    s = s || data || {};
    const sel = s.selection || {};
    const tree = s.tree || {};
    const selProv = sel.provider && tree[sel.provider] ? sel.provider : null;
    if (!selProv) return;
    if (!curProvider || curProvider === lastSelProvider || !tree[curProvider]) {
      curProvider = selProv;
    }
    lastSelProvider = selProv;
  }

  function renderProviders() {
    const panel = document.getElementById(PANEL_ID);
    const box = panel.querySelector('.jh-prov');
    // 只留六个厂商（用户 2026-11-12 m05347 定的顺序）+ 系统/自有来源
    // 用户要求：模型面板里去掉 jet-hub-auto（它只是自动路由的占位，不是真厂商）
  const SYS_PROVIDERS = ['gpt', 'aggregate', 'deepseek-account'];
    const order = SYS_PROVIDERS.concat(PROVIDER_ORDER);
    var provs = Object.keys(data.tree || {}).filter(function (p) {
      return order.indexOf(p) >= 0;
    });
    provs.sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia < 0) ia = 99;
      if (ib < 0) ib = 99;
      return ia - ib;
    });
    box.innerHTML = '';
    if (!provs.length) {
      box.innerHTML = '<div class="jh-empty">没有拿到厂商列表</div>';
      return;
    }
    provs.forEach(function (p) {
      const d = document.createElement('div');
      d.className = 'jh-item' + (p === curProvider ? ' jh-sel' : '');
      d.title = p + '（' + data.tree[p].length + ' 个模型）';
      const nm = document.createElement('span');
      nm.className = 'jh-prov-name';
      nm.textContent = p;
      d.appendChild(nm);
      d.addEventListener('click', function (e) {
        curProvider = p;
        renderProviders();
        renderModels();
      });
      box.appendChild(d);
    });
  }

