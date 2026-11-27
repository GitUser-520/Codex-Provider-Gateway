/* Jethub 左栏入口 + 两级模型选择面板
 * 由 inject_jethub.js 通过 CDP 注入到 ChatGPT 桌面版页面
 * 依赖：jethub_proxy.py 在 127.0.0.1:8327 提供 /jethub/state、/jethub/select
 */
(function () {
  // 版本号一致才算真挂着：改了面板要能立刻生效，不能被旧的 mounted 挡住（开发期踩过）
  const PANEL_VER = 72;
  if (window.__jethub && window.__jethub.mounted && window.__jethub.version === PANEL_VER
      && document.getElementById('jethub-nav-entry')) return 'already-mounted';
  // 旧版本残留：先拆掉，重新挂一遍
  if (window.__jethub && window.__jethub.mounted) {
    ['jethub-usage', 'jethub-acc', 'jethub-panel', 'jethub-nav-entry',
     'jethub-ctx-entry', 'jethub-mpop']   // ctx 图标也要清，否则旧的 display:contents 节点会留着
      .forEach(function (id) {
        var e = document.getElementById(id);
        if (e) e.remove();
      });
    window.__jethub = null;
  }

  // 用户 m26822「这个插件完全别依赖反代插件」：API 指向 daemon 的本地端点（8412），
  // 网关 8327 只作为极少数需要真网络的操作的回退口，正常路径不再碰它。
  const API = 'http://127.0.0.1:' + (window.__jhDataPort || 8412);
  const GATEWAY = 'http://127.0.0.1:8327';   // 仅积分/签到/建号这类必须走真网络时用
  const PANEL_ID = 'jethub-panel';
  const ENTRY_ID = 'jethub-nav-entry';
  // context（用量）面板自己的侧栏图标 —— 绝不借用 Jet Hub 那个入口
  const CTX_ENTRY_ID = 'jethub-ctx-entry';
  // context 图标：细柱状图，跟 Jet Hub 的三层菱形一眼区分得开
  // 三根等粗、等圆头的柱子，不带基线 —— 之前那条细轴线 + 粗柱子粗细不一，
  // 看起来像四块透明度不同的线条拼起来。统一 2.4 粗细、共用同一底边就协调了。
  const CTX_ICON = '<path d="M5.4 15.2V10.2M10 15.2V5.6M14.6 15.2V12.2"'
    + ' stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none"/>';
