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

  // ---------- 图标：三层堆叠（厂商→模型的分层感，与内置图标同为 filled path） ----------
  // 三层菱形：用户要求三片再紧凑一点。两轮收紧：
  //   原始  片高 5.8 / 缝 6.3 / 总高 17.9
  //   一轮  片高 5.0 / 缝 0.4 / 总高 15.8（还是偏松）
  //   现在  片高 4.2 / 缝 0.25 / 总高 13.1 —— 片身压扁 + 缝隙再收，三片真正叠成一摞，
  //         但仍留一丝缝，不至于糊成一块实心，保持「叠片」的辨识度。
  // 三层菱形：间隔保持紧凑（缝 0.3），整体绕 (10,10) 放大到 1.10 —— 纵向 13.1 → 14.4
  const ICON = [
    '<path d="M10 1.4 L17.9 3.7 L10 6 L2.1 3.7 Z" fill="currentColor"/>',
    '<path d="M10 6.3 L17.9 8.6 L10 10.9 L2.1 8.6 Z" fill="currentColor" opacity="0.62"/>',
    '<path d="M10 11.2 L17.9 13.5 L10 15.8 L2.1 13.5 Z" fill="currentColor" opacity="0.35"/>'
  ].join('');

  // ---------- 样式 ----------
  const CSS = `
/* ===== 同化层：全部取用 app 自己的设计 token，未命中则回落 ===== */
.jh-acc-head{display:flex;align-items:baseline;justify-content:space-between;padding:14px 16px 10px;flex:none}
.jh-acc-sum{font-size:11px;color:var(--color-text-tertiary, rgba(252,252,252,.498))}
.jh-chips{display:flex;flex-wrap:wrap;gap:6px;padding:0 14px 11px;
  border-bottom:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156))}
.jh-chip{font:inherit;font-size:11px;padding:4px 9px;border-radius:var(--radius-token-row, 9999px);
  border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));
  color:var(--color-text-secondary-solid, rgba(252,252,252,.71));cursor:pointer}
.jh-chip:hover{background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078))}
.jh-chip i{font-style:normal;color:var(--color-text-tertiary, rgba(252,252,252,.498));margin-left:3px}
.jh-chip.jh-chip-on{
  background:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 22%, transparent);
  border-color:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 55%, transparent);
  color:var(--color-text-primary, #fcfcfc)}
.jh-acc-list{flex:1 1 auto;min-height:0;overflow:auto;padding:9px 10px 10px}
.jh-acc-card{display:flex;align-items:center;gap:10px;padding:9px 10px;
  border-radius:var(--radius-md, 10px);
  border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));margin-bottom:6px}
.jh-acc-card:hover{background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078))}
.jh-acc-idx{width:16px;text-align:center;font-size:11px;color:var(--color-text-tertiary, rgba(252,252,252,.498))}
.jh-acc-main{flex:1;min-width:0}
.jh-acc-name{font-size:12.5px;color:var(--color-text-primary, #fcfcfc);display:flex;align-items:center;gap:6px;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jh-acc-name em{font-style:normal;font-size:10px;
  color:var(--app-color-icon-accent, rgb(100,164,224));
  border:1px solid color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 40%, transparent);
  border-radius:var(--radius-sm, 6px);padding:0 4px}
.jh-acc-meta{font-size:10.5px;color:var(--color-text-tertiary, rgba(252,252,252,.498));margin-top:2px}
.jh-acc-tag{font-size:10px;padding:2px 7px;border-radius:var(--radius-sm, 6px);
  color:var(--color-text-tertiary, rgba(252,252,252,.498));
  border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));white-space:nowrap}
.jh-acc-tag.jh-ok{color:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff));
  border-color:color-mix(in srgb, var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff)) 40%, transparent);
  background:color-mix(in srgb, var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff)) 10%, transparent)}
.jh-dot{width:6px;height:6px;border-radius:50%;
  background:var(--color-text-tertiary, rgba(252,252,252,.498));display:inline-block;flex:none}
.jh-dot.jh-on{background:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff));
  box-shadow:0 0 6px color-mix(in srgb, var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff)) 60%, transparent)}
.jh-acc-claim{flex:none;border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));
  color:var(--color-text-secondary-solid, rgba(252,252,252,.71));
  border-radius:var(--radius-sm, 6px);padding:3px 10px;font-size:12px;cursor:pointer;
  font-family:inherit;line-height:18px;transition:background .15s,border-color .15s,color .15s}
.jh-acc-claim:hover{background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078));
  color:var(--color-text-primary, #fcfcfc)}
.jh-acc-claim[disabled]{opacity:.55;cursor:default}
.jh-acc-claim.jh-done{color:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff));
  border-color:color-mix(in srgb, var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff)) 45%, transparent)}
.jh-acc-claim.jh-warn{color:var(--color-text-caution, #ffd240);
  border-color:color-mix(in srgb, var(--color-text-caution, #ffd240) 45%, transparent)}
.jh-acc-foot{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex:none;
  padding:9px 16px;border-top:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  font-size:10.5px;color:var(--color-text-tertiary, rgba(252,252,252,.498))}
.jh-acc-add{flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:26px;height:26px;padding:0;border-radius:7.5px;font-size:17px;line-height:1;font-weight:400;
  border:1px solid color-mix(in srgb, var(--app-color-icon-accent) 45%, transparent);
  background:color-mix(in srgb, var(--app-color-icon-accent) 16%, transparent);
  color:var(--app-color-icon-accent, rgb(100,164,224));cursor:pointer}
.jh-acc-add:hover{background:color-mix(in srgb, var(--app-color-icon-accent) 28%, transparent)}
.jh-acc-add[disabled]{opacity:.35;cursor:default}
  .jh-reopen{color:var(--app-color-icon-accent,rgb(100,164,224));text-decoration:none;cursor:pointer;margin-left:2px}
  .jh-reopen:hover{text-decoration:underline}
.jh-acc-last{flex:1 1 auto;min-width:0;margin-right:auto;color:var(--color-text-tertiary, rgba(252,252,252,.498));overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.jh-acc-loading{padding:22px 16px;font-size:12px;color:var(--color-text-tertiary, rgba(252,252,252,.498))}
.jh-empty{padding:18px;text-align:center;font-size:12px;color:var(--color-text-tertiary, rgba(252,252,252,.498))}
#jethub-acc .jh-acc-refresh{flex:none;width:22px;height:22px;margin-left:2px;border:0;
  border-radius:var(--radius-sm, 6px);
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));
  color:var(--color-text-tertiary, rgba(252,252,252,.498));font-size:13px;line-height:1;cursor:pointer;
  display:flex;align-items:center;justify-content:center;padding:0;}
#jethub-acc .jh-acc-refresh:hover{background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078));
  color:var(--color-text-primary, #fcfcfc);}
#jethub-acc .jh-acc-credit{flex:none;display:flex;align-items:baseline;gap:3px;margin-right:8px;
  font-variant-numeric:tabular-nums;}
#jethub-acc .jh-acc-credit b{font-size:12.5px;font-weight:600;
  color:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff));letter-spacing:.2px;}
#jethub-acc .jh-acc-credit i{font-style:normal;font-size:10.5px;
  color:var(--color-text-tertiary, rgba(252,252,252,.498));}
#jethub-acc .jh-acc-credit-err,#jethub-acc .jh-acc-credit-err b{
  color:var(--color-text-danger-soft, #ff6764);font-size:11.5px;}
#jethub-acc .jh-acc-credit-wait{color:var(--color-text-tertiary, rgba(252,252,252,.498));font-size:11.5px;}
/* 凭据失效时的「重登」—— 与其显示一个说不清原因的「无」，不如给一个可点的动作。
   形状刻意做成小药丸，与只读的数字/「网络」「受限」区分开：能点的是它，不能点的不是。 */
#jethub-acc .jh-acc-relogin{flex:none;padding:1px 7px;border-radius:7px;font-size:11px;
  font-family:inherit;cursor:pointer;
  color:var(--color-text-primary, #fcfcfc);
  background:color-mix(in srgb, var(--color-text-danger-soft, #ff6764) 22%, transparent);
  border:1px solid color-mix(in srgb, var(--color-text-danger-soft, #ff6764) 46%, transparent);}
#jethub-acc .jh-acc-relogin:hover{
  background:color-mix(in srgb, var(--color-text-danger-soft, #ff6764) 34%, transparent);}
#jethub-acc{position:fixed;z-index:2147483000;width:400px;
  /* ★ 液态玻璃（用户 2026-11-13 m12720「高斯模糊太重了，使劲降，到液态玻璃的效果」）。
     和「毛玻璃 / frosted」的区别就在这四个数值上：
       ① blur 极低（6px，原来是 24px）—— 玻璃是「透过」，不是「磨砂」，背景轮廓要认得出来；
       ② saturate 拉高（180%）—— 透过来的背景颜色更浓，这是液态玻璃最像玻璃的一点；
       ③ brightness 微提（1.06）—— 让底下的暗背景不发死，玻璃才有「折射」感；
       ④ 底色不透明度反而要降（68%→88%）—— 不然低模糊 + 高不透 = 一块灰板，白降了。
     再加一道顶部内高光（inset 0 1px 0）和一道更亮的沿口（0 0 0 .5px），
     模拟玻璃边缘的折射亮线 —— 这两条是「液态玻璃」和「半透明面板」的分界。 */
  background:linear-gradient(360deg,
    color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 68%, transparent) 0%,
    color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 88%, transparent) 100%);
  border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  border-radius:var(--popover-radius, 15px);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.10),
    inset 0 -1px 0 rgba(255,255,255,.03),
    var(--shadow-dropdown-overlay, 0 0 0 .5px rgba(252,252,252,.084), 0px 8px 16px -4px #0000001f);
  overflow:hidden;display:flex;flex-direction:column;max-height:calc((100vh - 40px) * .75);
  font-family:var(--default-font-family, inherit);color:var(--color-text-primary, #fcfcfc);
  transform-origin:0% 0%; will-change:opacity, transform;
  -webkit-backdrop-filter:blur(6px) saturate(180%) brightness(1.06);
  backdrop-filter:blur(6px) saturate(180%) brightness(1.06)}
/* 进出场必须用 keyframes，不能把起始位移写进基础规则 —— 否则移除进场类时
   会先「瞬移」回基础规则的位移，再开始退场动画（用户 2026-11-13 m09906 报的现象） */
#jethub-acc.jh-acc-in{
  animation:jhAccInOp .14s cubic-bezier(.3,0,.2,1) both,
            jhAccInTf .19s cubic-bezier(.22,1.22,.36,1) both}
#jethub-acc.jh-acc-out{
  animation:jhAccOutOp .12s cubic-bezier(.4,0,1,1) both,
            jhAccOutTf .14s cubic-bezier(.4,0,.6,1) both}
@keyframes jhAccInOp{from{opacity:0}to{opacity:1}}
@keyframes jhAccInTf{from{transform:translate(-8px,-8px) scale(.97)}to{transform:none}}
@keyframes jhAccOutOp{from{opacity:1}to{opacity:0}}
@keyframes jhAccOutTf{from{transform:none}to{transform:translate(-8px,-8px) scale(.97)}}

#${PANEL_ID}{
  position:fixed; left:60px; top:74px; width:392px; z-index:2147483000;
  /* 照 Codex 原版 Popover 的写法（asar: d933bd111bc3.css 的 .Popover-x1v5UD[data-translucent]）：
     底色用「半透明纵向渐变」而不是纯色，底部更透、顶部更实，毛玻璃才有纵深。
     原版深色是 linear-gradient(360deg,#56586940 0%,#5658697d 100%)，这里换成主题色做同样的事。
     ★ 液态玻璃，配方同 #jethub-acc（用户 2026-11-13 m12720「高斯模糊太重了，使劲降，到液态玻璃的效果」）。
       本面板压在聊天正文上，正文是大号亮白字，所以亮度提得比账号面板更狠一点（1.10），
       底色压到 66%→86% —— 透过来的正文轮廓必须认得出来，否则就不是玻璃而是灰板。 */
  background:linear-gradient(360deg,
    color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 66%, transparent) 0%,
    color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 86%, transparent) 100%);
  color:var(--color-text-primary, #fcfcfc);
  border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  border-radius:var(--popover-radius, 15px);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.12),
    inset 0 -1px 0 rgba(255,255,255,.03),
    var(--shadow-dropdown-overlay, 0 0 0 .5px rgba(252,252,252,.084), 0px 8px 16px -4px #0000001f);
  font-family:var(--default-font-family, inherit); font-size:13px; overflow:hidden;
  display:none;
  /* 动效照抄原版浮层（asar: 2f9c006a8330.css 的 .menu-YJNVKo + @keyframes menu-in）：
     ★ 模糊是**恒定值**，绝不参与过渡 —— 原版 keyframes 里只有 opacity 和 scale。
     改模糊值会让浏览器每帧重算整块背景，动画越强越卡；
     靠 opacity 淡入把「恒定的玻璃」逐步显出来，观感反而更强更顺。 */
  opacity:0; transform:scale(.8); transform-origin:50% 100%;
  will-change:transform, opacity;
  -webkit-backdrop-filter:blur(6px) saturate(190%) brightness(1.10);
  backdrop-filter:blur(6px) saturate(190%) brightness(1.10);
  transition:opacity .18s cubic-bezier(.22,1.22,.36,1),
             transform .18s cubic-bezier(.22,1.22,.36,1);
}
#${PANEL_ID}.jh-open{display:block;opacity:1;transform:scale(1);}
/* 关面板时先留在屏幕上淡出，再 display:none */
#${PANEL_ID}.jh-closing{display:block;opacity:0;transform:scale(.8);
  transition:opacity .14s cubic-bezier(.4,0,.8,1), transform .14s cubic-bezier(.4,0,.8,1);}
.jh-head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 8px}
.jh-title{font-weight:600;font-size:13.5px;letter-spacing:.2px;color:var(--color-text-primary, #fcfcfc)}
.jh-x{background:none;border:0;color:var(--color-text-tertiary, rgba(252,252,252,.498));
  cursor:pointer;font-size:17px;line-height:1;padding:2px 4px;border-radius:var(--radius-sm, 6px)}
.jh-x:hover{color:var(--color-text-primary, #fcfcfc);
  background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078))}
.jh-cur{display:none;margin:0 14px 10px;padding:7px 10px;border-radius:var(--radius-md, 10px);
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));
  font-size:12px;color:var(--color-text-secondary-solid, rgba(252,252,252,.71));
  justify-content:space-between;gap:8px}
.jh-cur b{color:var(--color-text-primary, #fcfcfc);font-weight:600;
  font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
.jh-cols{display:flex;gap:8px;border-top:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));height:305px}
.jh-effwrap{border-top:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));padding:9px 12px 13px}
.jh-efflabel{font-size:11.5px;color:var(--color-text-tertiary, rgba(252,252,252,.498));margin-bottom:7px}
.jh-effs{display:flex;flex-wrap:wrap;gap:4px}
.jh-eff{padding:3px 7px;font-size:11.5px;border-radius:var(--radius-sm, 6px);
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));
  color:var(--color-text-secondary-solid, rgba(252,252,252,.71));
  font-size:11.5px;cursor:pointer;border:1px solid transparent;line-height:1.55;user-select:none}
.jh-eff:hover{background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078));
  color:var(--color-text-primary, #fcfcfc)}
.jh-eff.jh-on{
  background:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 24%, transparent);
  color:var(--color-text-primary, #fcfcfc);font-weight:600;
  border-color:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 55%, transparent)}
/* 输入框里「模型名 强度」的强度部分：原生那套 9 层叠字太脆（React 每次 re-render 都会重画），
   改成我们自己往 ModelPickerTriggerLabel 里塞一个 span，样式跟着原生一致的说明文字色。
   颜色取原生 .498 的半透明白（与模型名的纯白区分开），不要再叠 opacity（会淡成灰雾）。
   用户 m15737 的现场就是原生层被写坏后一片空白 / 挂着上一个模型的 Medium。 */
.jh-efftxt{white-space:nowrap;flex:none;color:var(--color-text-tertiary, rgba(252,252,252,.498));
  margin-left:5px;font-size:inherit;line-height:inherit}
.jh-col{overflow-y:auto;padding:6px 0;scrollbar-width:thin}
.jh-prov{white-space:nowrap;width:var(--jh-lw,132px);flex:none;
  border-right:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156))}
.jh-mods{flex:none;min-width:0;width:var(--jh-lw,132px)}
.jh-col::-webkit-scrollbar{width:7px}
.jh-col::-webkit-scrollbar-thumb{
  background:var(--color-token-scrollbar-slider-active-background, rgba(252,252,252,.156));border-radius:4px}
.jh-item{display:flex;align-items:center;white-space:nowrap;padding:6px 12px;cursor:pointer;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;color:var(--color-text-secondary-solid, rgba(252,252,252,.71));
  font-size:12.5px;line-height:1.35}
/* 模型列文字整体左移：左侧内边距从 12 收到 4，贴近中间分隔线，可显示宽度多出 8px */
.jh-mods .jh-item{padding-left:4px}
.jh-item:hover{background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078));
  color:var(--color-text-primary, #fcfcfc)}
.jh-item.jh-sel{
  background:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 20%, transparent);
  color:var(--color-text-primary, #fcfcfc);font-weight:600}
.jh-item.jh-cur-model{color:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff))}
.jh-item.jh-cur-model::after{content:" ✓";font-size:11px}
.jh-item.jh-dim{color:var(--color-text-tertiary, rgba(252,252,252,.498))}
/* 让输入框右下角的模型名按内容撑开，向左延伸而不是被省略号截断 */
span[class*="ModelPickerTriggerModelText"]{max-width:none !important;overflow:visible !important;
  text-overflow:clip !important;white-space:nowrap !important;display:inline-block !important}
button[aria-haspopup="menu"]:has(span[class*="ModelPickerTriggerModelText"]){max-width:none !important;
  overflow:visible !important}
.jh-item.jh-dim:hover{color:var(--color-text-primary, #fcfcfc)}
/* 上游明确报过「限流 / 凭据失效」的模型标黄 + 右侧小感叹号，悬停给原因。
   用户 m24537「感觉我选什么模型都是随机的」—— 其中一半来自这些模型每轮都
   失败却一声不吭。标出来，比背后偷偷换模型诚实。 */
.jh-item.jh-bad{color:var(--app-color-icon-warning, #e0a33e)}
.jh-item.jh-bad:hover{color:var(--app-color-icon-warning, #e0a33e)}
.jh-badmark{margin-left:4px;flex:none;font-size:10px;line-height:1;padding:1px 3px;border-radius:3px;
  background:color-mix(in srgb, var(--app-color-icon-warning, #e0a33e) 22%, transparent)}
.jh-empty{padding:14px 12px;color:var(--color-text-tertiary, rgba(252,252,252,.498));font-size:12px}
/* 底栏（账号数 + 「点模型即时切换」提示）已按用户 2026-11-13 m12651 整行删除：
   这一行的信息在账号面板里都有，留着只是白占高度。 */
.jh-item.jh-flash{animation:jh-flash .5s ease}
@keyframes jh-flash{0%{background:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 42%, transparent)}
  100%{background:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 20%, transparent)}}

/* 原生上下文占比指示器：按用户 2026-11-13 m14241「原版的上下文占比去掉」隐藏，
   换成下面这套自己的指标条 + 可点圆圈 */
span[aria-label^="上下文用量"]{display:none !important}

/* ---------- 用量指标条（模型按钮左边） ---------- */
#jethub-meter{display:flex;align-items:center;gap:9px;height:28px;flex:none;
  font-family:var(--default-font-family, inherit);font-size:11px;line-height:1;
  color:var(--color-text-tertiary, rgba(252,252,252,.55));white-space:nowrap;
  -webkit-user-select:none;user-select:none}
#jethub-meter .jh-mt{display:inline-flex;align-items:center;gap:3px;letter-spacing:.2px}
#jethub-meter .jh-mt b{font-weight:600;
  color:var(--color-text-secondary, rgba(252,252,252,.78));font-variant-numeric:tabular-nums}
#jethub-meter .jh-mt.jh-tps b{color:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff))}
#jethub-meter .jh-mt.jh-cache b{color:var(--app-color-icon-accent, rgb(100,164,224))}
/* 上游失败提示：只在真有错误时出现（hidden 控制），文字给一点底噪让它跳出来 */
#jethub-meter .jh-err{display:inline-flex;align-items:center;gap:4px;padding:2px 6px 2px 5px;
  border-radius:6px;font-size:11px;cursor:default;letter-spacing:.2px;
  border:1px solid transparent}
#jethub-meter .jh-err[hidden]{display:none !important}
#jethub-meter .jh-err::before{content:"";width:5px;height:5px;border-radius:50%;
  background:currentColor;flex:none;opacity:.9}
#jethub-meter .jh-err-balance{color:var(--app-color-text-warning, #e0a340);
  background:color-mix(in srgb, var(--app-color-text-warning, #e0a340) 14%, transparent);
  border-color:color-mix(in srgb, var(--app-color-text-warning, #e0a340) 30%, transparent)}
#jethub-meter .jh-err-auth,
#jethub-meter .jh-err-context,
#jethub-meter .jh-err-server{color:var(--app-color-text-danger, #e5534b);
  background:color-mix(in srgb, var(--app-color-text-danger, #e5534b) 13%, transparent);
  border-color:color-mix(in srgb, var(--app-color-text-danger, #e5534b) 28%, transparent)}
#jethub-meter .jh-err-rate,
#jethub-meter .jh-err-other{color:var(--color-text-secondary, rgba(252,252,252,.78));
  background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.07));
  border-color:var(--color-border-primary-outline, rgba(252,252,252,.156))}
/* 圆环：18×18，比原生的 12 大一圈，好点也好认 */
#jethub-meter-ring{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;
  padding:0;margin:0;border:0;background:transparent;cursor:pointer;border-radius:50%;
  transition:background .12s ease}
#jethub-meter-ring:hover{background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.07))}
#jethub-meter-ring svg{display:block;overflow:visible}
#jethub-meter-ring circle{fill:none;stroke-width:2.4}
#jethub-meter-ring .jh-rbg{stroke:currentColor;opacity:.18}
#jethub-meter-ring .jh-rfg{stroke:var(--app-color-icon-accent, rgb(100,164,224));
  transition:stroke-dashoffset .18s ease-out, stroke .2s ease}
#jethub-meter-ring.jh-warn .jh-rfg{stroke:var(--app-color-text-warning, #e0a340)}
#jethub-meter-ring.jh-full .jh-rfg{stroke:var(--app-color-text-danger, #e5534b)}
#jethub-meter-ring.jh-ok .jh-rfg{stroke:var(--app-color-icon-accent, var(--app-color-text-accent, #83c3ff))}
#jethub-meter.jh-off{opacity:.4}

/* ---------- 点圆圈展开的用量卡（仿 m14243 的原生横幅） ---------- */
#jethub-mpop{position:fixed;z-index:2147483002;display:none;
  width:396px;box-sizing:border-box;padding:14px 16px 15px;border-radius:14px;
  background:color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 92%, transparent);
  -webkit-backdrop-filter:blur(6px) saturate(180%) brightness(1.06);
  backdrop-filter:blur(6px) saturate(180%) brightness(1.06);
  border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
  box-shadow:0 12px 34px rgba(0,0,0,.46), inset 0 1px 0 rgba(255,255,255,.10);
  color:var(--color-text-primary, #fcfcfc);font-family:var(--default-font-family, inherit);
  transform-origin:50% 100%}
#jethub-mpop.jh-open{display:block;animation:jhMpopIn .13s cubic-bezier(.22,1.16,.36,1)}
@keyframes jhMpopIn{from{opacity:0;transform:scale(.94) translateY(3px)}to{opacity:1;transform:none}}
#jethub-mpop .jh-mp-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px}
#jethub-mpop .jh-mp-used{font-size:23px;font-weight:600;letter-spacing:-.2px;
  font-variant-numeric:tabular-nums;line-height:1.1}
#jethub-mpop .jh-mp-cw{font-size:13px;font-weight:400;
  color:var(--color-text-tertiary, rgba(252,252,252,.55));margin-left:5px}
#jethub-mpop .jh-mp-pct{font-size:21px;font-weight:600;font-variant-numeric:tabular-nums;
  color:var(--color-text-primary, #fcfcfc);line-height:1.1}
#jethub-mpop .jh-mp-pctlbl{font-size:12px;
  color:var(--color-text-tertiary, rgba(252,252,252,.55));margin-left:4px}
#jethub-mpop .jh-mp-bar{position:relative;display:flex;height:14px;margin-top:13px;
  border-radius:4px;overflow:hidden;background:rgba(252,252,252,.10)}
#jethub-mpop .jh-mp-fresh{background:var(--app-color-icon-accent, rgb(100,164,224))}
#jethub-mpop .jh-mp-cached{background:color-mix(in srgb,
  var(--app-color-icon-accent, rgb(100,164,224)) 42%, transparent)}
#jethub-mpop .jh-mp-rest{flex:1 1 auto;background:rgba(252,252,252,.09)}
#jethub-mpop .jh-mp-leg{display:flex;flex-wrap:wrap;gap:12px;margin-top:11px;
  font-size:11.5px;color:var(--color-text-tertiary, rgba(252,252,252,.55))}
#jethub-mpop .jh-mp-leg i{display:inline-block;width:8px;height:8px;border-radius:2px;
  margin-right:5px;vertical-align:-1px;font-style:normal}
#jethub-mpop .jh-mp-leg b{font-weight:600;
  color:var(--color-text-secondary, rgba(252,252,252,.78));font-variant-numeric:tabular-nums}
  /* ---------- 用量面板：外观完全跟随 Jet Hub 账号面板（反代插件）的设计语言 ----------
     取同一套 token：液态玻璃（blur 6 / saturate 180% / brightness 1.06）、
     --popover-radius 圆角、--color-border-primary-outline 描边、
     --app-color-background-elevated-secondary 卡片底、--app-color-icon-accent 强调色。
     尺寸按用户要求缩到原来的一半：782×496 → 392×248 左右。 */
  #jethub-usage{position:fixed;left:0;top:auto;bottom:96px;
    z-index:2147483004;display:none;flex-direction:column;
    width:392px;max-width:calc(100vw - 16px);max-height:calc(100vh - 24px);
    border-radius:var(--popover-radius, 15px);overflow:hidden;
    background:linear-gradient(360deg,
      color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 68%, transparent) 0%,
      color-mix(in srgb, var(--color-surface-elevated-secondary, rgb(38,38,38)) 88%, transparent) 100%);
    color:var(--color-text-primary, #fcfcfc);
    border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
    box-shadow:
      inset 0 1px 0 rgba(255,255,255,.10),
      inset 0 -1px 0 rgba(255,255,255,.03),
      var(--shadow-dropdown-overlay, 0 0 0 .5px rgba(252,252,252,.084), 0px 8px 16px -4px #0000001f);
    font-family:var(--default-font-family, inherit);
    transform-origin:0% 0%;
    -webkit-backdrop-filter:blur(6px) saturate(180%) brightness(1.06);
    backdrop-filter:blur(6px) saturate(180%) brightness(1.06)}
  #jethub-usage.jh-open{display:flex;animation:jhUIn .16s cubic-bezier(.22,1.22,.36,1) both}
  @keyframes jhUIn{from{opacity:0;transform:translate(-6px,-6px) scale(.98)} to{opacity:1;transform:none}}

  /* 头部：照 .jh-acc-head 的排版（14px 16px 10px、基线对齐、标题 13.5 600） */
  #jethub-usage .jh-u-head{display:flex;align-items:baseline;gap:6px;flex:none;
    padding:9px 14px 9px;border-bottom:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156))}
  #jethub-usage .jh-u-title{font-weight:600;font-size:14.5px;letter-spacing:.3px;
    color:var(--color-text-primary, #fcfcfc)}
  #jethub-usage .jh-u-acts{margin-left:auto;display:flex;align-items:center;gap:2px}
  #jethub-usage .jh-u-ico{display:inline-flex;align-items:center;justify-content:center;
    width:22px;height:22px;border-radius:var(--radius-sm, 6px);cursor:pointer;
    color:var(--color-text-tertiary, rgba(252,252,252,.498));border:0}
  #jethub-usage .jh-u-ico:hover{color:var(--color-text-primary, #fcfcfc);
    background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078))}
  #jethub-usage .jh-u-back{display:inline-flex;align-items:center;justify-content:center;
    width:22px;height:22px;flex:none;border-radius:var(--radius-sm, 6px);cursor:pointer;
    color:var(--color-text-tertiary, rgba(252,252,252,.498))}
  #jethub-usage .jh-u-back:hover{color:var(--color-text-primary, #fcfcfc);
    background:var(--color-background-primary-soft-hover, rgba(252,252,252,.078))}
  #jethub-usage .jh-u-body{flex:1 1 auto;min-height:0;overflow:auto;padding:10px 12px 12px;
    scrollbar-width:thin;                      /* Firefox */
    scrollbar-color:rgba(252,252,252,.28) transparent}
  /* 右侧竖滚动条：细、圆头、默认就可见（Chromium / Electron） */
  #jethub-usage .jh-u-body::-webkit-scrollbar{width:8px}
  #jethub-usage .jh-u-body::-webkit-scrollbar-track{background:transparent}
  #jethub-usage .jh-u-body::-webkit-scrollbar-thumb{
    background:rgba(252,252,252,.28);border-radius:4px;
    border:2px solid transparent;background-clip:padding-box}
  #jethub-usage .jh-u-body::-webkit-scrollbar-thumb:hover{
    background:rgba(252,252,252,.46);background-clip:padding-box}

  /* 下拉/文字：照 .jh-chip 与 .jh-acc-meta 的字号色阶 */
  #jethub-usage .jh-u-sel{display:flex;align-items:center;gap:6px;font-size:11px;
    margin:0 0 8px;color:var(--color-text-tertiary, rgba(252,252,252,.498))}
  #jethub-usage .jh-u-sel select{height:22px;padding:0 6px;border-radius:var(--radius-sm, 6px);
    font:inherit;font-size:11px;cursor:pointer;
    color:var(--color-text-secondary-solid, rgba(252,252,252,.71));
    background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032));
    border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156))}

  /* 柱状图：高度减半（原 140 → 66），柱身圆角与描边跟随卡片 */
  #jethub-usage .jh-u-chart{display:flex;align-items:flex-end;gap:4px;height:112px;
    border-bottom:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156))}
  #jethub-usage .jh-u-col{flex:1 1 0;min-width:0;height:100%;display:flex;flex-direction:column;
    justify-content:flex-end;align-items:center}
  #jethub-usage .jh-u-top{display:block;font-size:10.5px;line-height:1.15;margin-bottom:3px;
    white-space:nowrap;letter-spacing:-.1px;font-weight:600;
    color:var(--color-text-primary, #fcfcfc);
    font-variant-numeric:tabular-nums}
  /* 柱子颜色 = Token 统计里「输入（缓存输入）」那一档 = U_PAL[0]，即 accent 全色 */
  #jethub-usage .jh-u-bar{width:100%;border-radius:var(--radius-sm, 6px) var(--radius-sm, 6px) 0 0;
    min-height:2px;
    background:var(--app-color-icon-accent, rgb(100,164,224))}
  /* 峰值柱同色，不再另调 —— 全部柱子统一色 */
  #jethub-usage .jh-u-bar.jh-u-hi{
    background:var(--app-color-icon-accent, rgb(100,164,224))}
  #jethub-usage .jh-u-ax{display:flex;gap:4px;margin-top:6px;font-size:10px;text-align:center;
    color:var(--color-text-primary, #fcfcfc);font-weight:600;
    font-variant-numeric:tabular-nums}
  #jethub-usage .jh-u-ax span{flex:1 1 0;min-width:0;overflow:hidden;white-space:nowrap}

  /* 环形图卡片：照 .jh-acc-card 的底/描边/圆角，尺寸减半 */
  #jethub-usage .jh-u-rings{display:flex;gap:8px;margin-top:10px}
  /* 用户要求：两块卡片底部上收，图例文字跟着上移，圆环分毫不动 */
  #jethub-usage .jh-u-card{flex:1 1 0;min-width:0;padding:8px 9px 2px;
    border-radius:var(--radius-md, 10px);
    border:1px solid var(--color-border-primary-outline, rgba(252,252,252,.156));
    background:var(--app-color-background-elevated-secondary, rgba(252,252,252,.032))}
  #jethub-usage .jh-u-ct{font-size:11px;font-weight:600;margin-bottom:5px;
    color:var(--color-text-secondary-solid, rgba(252,252,252,.71))}
  /* 用户要求：只把圆圈半径放大到 1.20 倍（64 → 77），其余一概不动。 */
  #jethub-usage .jh-u-donut{position:relative;width:77px;height:77px;margin:0 auto}
  #jethub-usage .jh-u-donut svg{display:block;width:77px;height:77px;transform:rotate(-90deg)}
  #jethub-usage .jh-u-hole{position:absolute;inset:11px;display:flex;flex-direction:column;
    align-items:center;justify-content:center;pointer-events:none;text-align:center}
  #jethub-usage .jh-u-hole b{font-size:10.5px;font-weight:600;line-height:1.15;
    font-variant-numeric:tabular-nums;color:var(--color-text-primary, #fcfcfc)}
  #jethub-usage .jh-u-hole span{font-size:8px;margin-top:1px;
    color:var(--color-text-tertiary, rgba(252,252,252,.498))}
  #jethub-usage .jh-u-leg{display:flex;flex-direction:column;gap:3px;margin-top:3px;font-size:9.5px;
    color:var(--color-text-tertiary, rgba(252,252,252,.498))}
  #jethub-usage .jh-u-leg div{display:flex;align-items:center;gap:5px;min-width:0}
  #jethub-usage .jh-u-leg i{flex:0 0 auto;width:6px;height:6px;border-radius:2px}
  #jethub-usage .jh-u-leg span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #jethub-usage .jh-u-leg b{font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;
    color:var(--color-text-primary, #fcfcfc)}

  /* 月视图（深一级）：网格同样减半 */
  #jethub-usage .jh-u-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(30px,1fr));gap:5px}
  #jethub-usage .jh-u-grid .jh-u-col{height:56px}
  /* 月视图（田字）里的日期也用亮白，跟底部坐标轴一致 */
  #jethub-usage .jh-u-day{font-size:8.5px;margin-top:2px;white-space:nowrap;
    color:var(--color-text-primary, #fcfcfc);font-weight:600;
    font-variant-numeric:tabular-nums}
  /* 月视图：一行 5 个，行高固定 76px。超过一屏就自然撑高、由 .jh-u-body 滚动，
     这样账本攒到一个月以上（30+ 天）也能翻。原来锁 grid-template-rows:1fr
     会把所有行压进可视区，超过 10 天就挤成一坨。 */
  #jethub-usage.jh-deep .jh-u-body{display:block;min-height:0;overflow-y:scroll;
    overscroll-behavior:contain;scrollbar-gutter:stable}
  #jethub-usage.jh-deep .jh-u-grid{grid-template-columns:repeat(5,1fr);
    grid-auto-rows:76px;gap:8px 6px}
  #jethub-usage.jh-deep .jh-u-grid .jh-u-col{height:76px}
  #jethub-usage .jh-u-empty{font-size:11px;padding:16px 0;text-align:center;
    color:var(--color-text-tertiary, rgba(252,252,252,.498))}

  /* ---------- 侧栏两个入口图标：放大 + 降低透明度 ----------
     放大用 transform（不影响布局，两个图标不会互相挤动）；
     透明度对 svg 下手（侧栏按钮着色由 Tailwind 变量驱动，改 color 会被盖掉）。 */
  #jethub-ctx-entry button svg{opacity:.78;transform:scale(1.12)}
  #jethub-ctx-entry button:hover svg{opacity:.95;transform:scale(1.12)}
  #jethub-nav-entry button svg{opacity:.56;transform:scale(1.10)}
  #jethub-nav-entry button:hover svg{opacity:.80;transform:scale(1.10)}
`;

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


  // ---------- 用量指标条（用户 m14241）----------
  // 位置：模型选择按钮的左边。原生上下文指示器（span[aria-label^="上下文用量"]）在 CSS 里
  // 已经 display:none，我们这条插在同一层（gap-1 容器）里，正好落在模型按钮前面。
  // 数据来自 8327 的 /jethub/usage → session（Codex 自己写进 rollout 的 token_count）。
  const METER_ID = 'jethub-meter';
  const MPOP_ID = 'jethub-mpop';

  // ---------- 用量面板（m26473：入口挂 jethub 面板底部，打开是窗口内大悬浮框） ----------
  const USAGE_ID = 'jethub-usage';
  const USAGE_MAX_AGE_DAYS = 31;   // 超过 1 个月的历史不采集
  const DATA_API = 'http://127.0.0.1:' + (window.__jhDataPort || 8412);   // daemon 起的只读数据口
  // Codex 侧没有 DSH 的 --dsw-* 令牌，全部落到 --app-color-* / --color-* 上。
  const U_PAL = [
    'var(--app-color-icon-accent, rgb(100,164,224))',
    'color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 44%, transparent)',
    'var(--app-color-accent-green, rgb(90,190,140))',
    'var(--app-color-accent-purple, rgb(162,132,222))',
    'var(--app-color-accent-orange, rgb(226,160,80))'
  ];
  const U_ICON_GRID = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">'
    + '<rect x="1.6" y="1.6" width="5.1" height="5.1" rx="1.2" stroke="currentColor" stroke-width="1.2"/>'
    + '<rect x="9.3" y="1.6" width="5.1" height="5.1" rx="1.2" stroke="currentColor" stroke-width="1.2"/>'
    + '<rect x="1.6" y="9.3" width="5.1" height="5.1" rx="1.2" stroke="currentColor" stroke-width="1.2"/>'
    + '<rect x="9.3" y="9.3" width="5.1" height="5.1" rx="1.2" stroke="currentColor" stroke-width="1.2"/></svg>';
  const U_ICON_X = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">'
    + '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.4" '
    + 'stroke-linecap="round"/></svg>';
  const U_ICON_BACK = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none">'
    + '<path d="M9.6 3.4L5 8l4.6 4.6" stroke="currentColor" stroke-width="1.5" '
    + 'stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const U_ICON_CHART = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none">'
    + '<path d="M2.4 13.4h11.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>'
    + '<path d="M4.4 13V9.2M7.6 13V5.4M10.8 13V7.4" stroke="currentColor" stroke-width="1.6" '
    + 'stroke-linecap="round"/></svg>';

  let uData = null;      // 只在打开面板那一刻拉一次（用户 m26473）
  let uBusy = false;
  let uBig = false;
  const R = 6.4;                       // 圆环半径（viewBox 16×16）
  const CIRC = 2 * Math.PI * R;
  let meterTimer = null;

  function fmtTok(n) {
    n = Number(n) || 0;
    // 用户要求：用量数值不显示小数，只要整数 + 单位
    if (n >= 1e6) return Math.round(n / 1e6) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(Math.round(n));
  }

  function meterHTML() {
    return '<span class="jh-mt jh-tot" title="本次会话累计 token（整会话账单）">Σ <b>—</b></span>' +
      '<span class="jh-mt jh-tps" title="最近 8 轮平均输出速度（只算首字之后，不含等模型的时间）">— <b>tok/s</b></span>' +
      '<span class="jh-mt jh-cache" title="整会话加权缓存命中率（cached / 全部输入 token）">缓存命中率 <b>—</b></span>' +
      '<button id="' + METER_ID + '-ring" type="button" aria-label="上下文用量"></button>' +
      // 上游失败提示（用户 m16088）：402 余额不足 / 401 凭据失效 / 429 限流时，
      // Codex 界面只会停住或重试，用户看到的是「模型不响应」。网关把最后一次
      // 失败的原文记下来了，这里翻成人话挂一个红点，点开看原文。
      '<span class="jh-mt jh-err" id="' + METER_ID + '-err" hidden></span>';
  }

  // 上游错误分类 → 中文短语。kind 由网关 jethub_proxy.py 的 _err_kind() 给出。
  const ERR_CN = {
    balance: '余额不足',
    auth: '凭据失效',
    rate: '被限流',
    context: '上下文超长',
    server: '上游故障',
    other: '上游报错'
  };

  function lastErrorText(le) {
    if (!le || !le.status) return '';
    const cn = ERR_CN[le.kind] || ERR_CN.other;
    // 上下文超长不显示状态码：上游有时把「内容过长」包在 HTTP 200 里发回来，
    // 写成「上下文超长（200）」自相矛盾，用户也看不懂。
    if (le.kind === 'context') return cn;
    return cn + '（' + le.status + '）';
  }

  function ringSVG(pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const off = CIRC * (1 - p / 100);
    return '<svg width="16" height="16" viewBox="0 0 16 16">' +
      '<circle class="jh-rbg" cx="8" cy="8" r="' + R + '"></circle>' +
      '<circle class="jh-rfg" cx="8" cy="8" r="' + R + '" transform="rotate(-90 8 8)" ' +
      'stroke-dasharray="' + CIRC.toFixed(2) + '" stroke-dashoffset="' + off.toFixed(2) + '"></circle>' +
      '</svg>';
  }

  function meterData() {
    // 新会话空态直接当作没有数据 —— 这样指标条、圆环、点开的用量卡三处
    // 一起清空，不用各自判断（用户 m15551「新会话还会显示刚才会话的参数」）。
    if (isNewChat()) return null;
    const s = (data && (data.sessionUsage || (data.usage && data.usage.session))) || null;
    if (!s || !s.ok) return null;
    // 会话匹配校验：网关现在按「面板上报的界面会话」统一取数，两边正常情况下
    // 一定是同一个 id。这里只在真的对不上时补一次刷新，**不**把数据清成「—」——
    // 之前是 `return null`，网关两条来源（面板 ?thread 与请求头）互相覆盖的那几秒
    // 会让指标条整块变「—」，用户看到的就是「数据没了」（m17451）。
    const live = window.__jhUsage;
    if (live && live.thread && s.thread && live.thread !== s.thread) {
      try { startMeter(); } catch (e) {}
    }
    return s;
  }

  // 是否停在「新会话」空态页。
  // 判据来自实测：新对话页只剩一行大标题「你想让我们在 CodexWork 中构建什么」，
  // 消息流容器 `[class*="thread-scroll-container"]` 数量为 0，用户气泡为 0。
  // 为什么需要它：新开会话时 Codex 还没发过请求，网关侧的 sessionUsage 仍是
  // 上一个会话那份 rollout 的数据 ⇒ 指标条会继续显示上次的 Σ / tok/s / 缓存
  // （用户 m15551「新会话还会显示刚才会话的参数」）。这里直接压成「—」。
  function isNewChat() {
    try {
      // ★ 必须判「可见」，不能只判存在（用户 m26136「开新会话显示上一个会话的参数」）：
      // 新会话页会留下上一个会话那个 0×0 的 `thread-scroll-container`，里面还揣着
      // 21,997 字符旧文字。只判存在 ⇒ 恒判「不是新会话」⇒ 指标条一直挂着旧数字。
      const sc = document.querySelector('[class*="thread-scroll-container"]');
      if (isVisibleEl(sc)) return false;
      const msgs = document.querySelectorAll('[data-message-author-role]');
      for (let i = 0; i < msgs.length; i++) {
        if (isVisibleEl(msgs[i])) return false;
      }
      const t = (document.body && document.body.innerText) || '';
      return /你想让我们在[\s\S]{0,40}构建什么/.test(t);
    } catch (e) {
      return false;
    }
  }

  function renderMeter() {
    const bar = document.getElementById(METER_ID);
    if (!bar) return;
    const s = meterData();
    const tot = bar.querySelector('.jh-tot b');
    const tps = bar.querySelector('.jh-tps');
    const cache = bar.querySelector('.jh-cache b');
    const ring = bar.querySelector('#' + METER_ID + '-ring');
    const errEl = bar.querySelector('#' + METER_ID + '-err');
    // 上游失败提示与「有没有本会话用量」无关：新会话里一出错也要立刻看得见
    renderMeterErr(errEl);
    // 新会话空态：上一份 rollout 的数字必须清掉，否则新会话里还挂着上个
    // 会话的 Σ / tok/s / 缓存 / 圆环（用户 m15551）。
    if (!s || !s.ok || isNewChat()) {
      bar.classList.add('jh-off');
      if (tot) tot.textContent = '—';
      if (tps) tps.innerHTML = '— <b>tok/s</b>';
      if (cache) cache.textContent = '—';
      if (ring) ring.innerHTML = ringSVG(0);
      return;
    }
    bar.classList.remove('jh-off');
    // 「总消耗 Σ」= 本次会话累计账单（total_token_usage.total_tokens），
    // 不是当前上下文大小 —— 后者是圆环/用量卡的事。用户 m15319 报「直接爆了」
    // 就是因为这里曾拿累计值当上下文，显示成 1.01M / 1M。
    if (tot) tot.textContent = fmtTok(Number(s.sessionTokens) || 0);
    if (tps) {
      const v = Number(s.tokensPerSec) || 0;
      tps.innerHTML = (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + ' <b>tok/s</b>';
    }
    // ★ 厂商不报缓存（实测 trae/* 十几次全 0）⇒ 显示「—」，不能显示 0%。
    //    0% 会被读成「缓存彻底失效、全在重算」，而真相是这个厂商压根不返回
    //    input_tokens_details.cached_tokens。网关按模型实测给出 cacheReported。
    if (cache) {
      cache.textContent = (s.cacheReported === false)
        ? '—'
        : (Number(s.cacheRate) || 0).toFixed(0) + '%';
      cache.parentNode.title = (s.cacheReported === false)
        ? '该模型不上报缓存命中数（上游不返回 cached_tokens），不是缓存失效'
        : '整会话加权缓存命中率（cached / 全部输入 token）';
    }
    if (ring) {
      ring.innerHTML = ringSVG(s.contextPct);
      // 环只反映「窗口用了多少」，阈值沿用 ≥60% 接近压缩点 / ≥35% 该留意 / ≤20% 宽裕。
      // 「什么时候自动压」由浮层里的压缩触发滑块单独控制，两者不混在一起。
      ring.className = s.contextPct >= 60 ? 'jh-full'
        : s.contextPct >= 35 ? 'jh-warn'
        : s.contextPct <= 20 ? 'jh-ok' : '';
      ring.setAttribute('aria-label', '上下文用量：' + (Number(s.contextPct) || 0).toFixed(0) + '%');
    }
    if (document.getElementById(MPOP_ID) &&
        document.getElementById(MPOP_ID).classList.contains('jh-open')) {
      renderMeterPop();
    }
  }

  // 上游失败提示：红点 + 文案，点一下把原始报文塞进 title。
  // 文案要与「模型不响应」区分开 —— 用户看到「余额不足（402）」才知道该充值或换账号，
  // 而不是以为插件坏了（用户 m16088）。
  // 两条轮询（/jethub/state 与 /jethub/usage）各自带回 lastError，谁后到听谁的。
  // 只比对象里的 `at` 不够 —— 后到的那条可能是 null（成功一轮后网关清掉了）。
  let _leAt = { state: 0, usage: 0 };
  function pickLastError(a, b) {
    if (_leAt.usage > _leAt.state) return b || null;
    return a || null;
  }

  function renderMeterErr(el) {
    if (!el) return;
    // ★ 2026-11-17：两处「上次上游失败」必须取**较新**的那一个。
    //   /jethub/state 与 /jethub/usage 是两条独立轮询，一条已经把 lastError 清成 null
    //   时另一条可能还揣着旧对象 ⇒ 用 `||` 会让成功之后指标条一直挂着「被限流（502）」，
    //   看起来像「修了没生效」。改为按 at 取新、并且 null 也要能覆盖旧值。
    const le = pickLastError(data && data.lastError, window.__jhUsage && window.__jhUsage.lastError);
    const txt = lastErrorText(le);
    if (!txt) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'jh-mt jh-err';
      el.removeAttribute('title');
      return;
    }
    el.hidden = false;
    el.textContent = txt;
    el.title = (le.message || '') + '\n（网关记下的上一次上游失败；失败原因解决后会自动消失）';
    el.className = 'jh-mt jh-err jh-err-' + (le.kind || 'other');
  }

  function mountMeter() {
    const btn = findComposerModelBtn();
    if (!btn || !btn.parentNode) return false;
    // ★ 坑：模型按钮外面套了一层 SPAN.in-data-[floating-composer-options]:contents，
    // 直接 insertBefore(bar, btn) 会插进那个 span 里，于是指标条叠到按钮上方（实测
    // bar y=828 / btn y=856）。必须先爬到 span 外面那一层（DIV.flex.items-center.gap-1），
    // 插在 span 之前，才是「模型按钮左边」。
    let ref = btn;
    for (let i = 0; i < 3; i++) {
      const p = ref.parentNode;
      if (!p || p === document.body) break;
      if (String(p.className || '').indexOf('contents') < 0) break;
      ref = p;
    }
    const host = ref.parentNode;
    if (!host) return false;
    let bar = document.getElementById(METER_ID);
    // ★ 2026-11-15 用户 m20790「数据面板没了」：光看结构不够，节点可能还挂在上一套
    // composer 里，而那套是 display:none / 0×0 —— 结构对但不可见时也必须重建。
    if (bar && bar.parentNode === host && bar.nextSibling === ref && isVisibleEl(bar)) {
      return true;
    }
    if (bar) bar.remove();
    bar = document.createElement('span');
    bar.id = METER_ID;
    bar.innerHTML = meterHTML();
    bar.querySelector('#' + METER_ID + '-ring').onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      toggleMeterPop();
    };
    host.insertBefore(bar, ref);
    renderMeter();
    return true;
  }

  function meterPopHTML() {
    const sd = meterData();
    // 新会话空态：没有本会话的 rollout，别显示 0 / 0 这种假数字
    if (!sd || !sd.ok) {
      // 空态也要有压缩滑块：它设的是全局阈值，跟本会话有没有用量无关。
      return '<div class="jh-mp-head"><div><span class="jh-mp-used">—</span>' +
        '<span class="jh-mp-cw">/ — tokens</span></div>' +
        '<div><span class="jh-mp-pct">—</span>' +
        '<span class="jh-mp-pctlbl">新会话暂无用量</span></div></div>';
    }
    const s = sd;
    const used = Number(s.contextUsed) || 0;
    const cw = Number(s.contextWindow) || 0;
    const pct = Number(s.contextPct) || 0;
    // ★ 进度条与图例必须用「本轮」的 input/cached，不能拿会话累计值。
    // 会话累计 inputTokens 是 27 轮加起来（1,087,872），拿它减 cached 得 342k，
    // 比当前上下文 84.5k 还大 —— 于是 freshW/cachedW 超出 100%、剩余段被压成 0
    // （实测 segs [114,248,0,2,232]）。本轮值在 s.last 里。
    // ★ 压缩那一轮 Codex 写的 last_token_usage 是「全 0」，这时绝不能拿
    // s.cachedTokens（整会话累计 20,877,440）来填 —— 实测图例变成
    // 「新增输入 0 / 缓存命中 20.9M」，两条加起来比上下文还大
    // （用户 m20718 看到 2116.7% 的那个会话）。没有本轮数据就老实显示「—」。
    // 厂商不报缓存时，卡片里的「缓存命中 0」同样是假信息，改显示「—」。
    const cacheOff = (s.cacheReported === false);
    const hasTurn = Boolean(s.last && Number(s.last.input_tokens) > 0);
    const lastIn = hasTurn ? Number(s.last.input_tokens) : 0;
    const cached = hasTurn ? Math.min(lastIn, Number(s.last.cached_input_tokens || 0)) : 0;
    const fresh = Math.max(0, lastIn - cached);
    // ★ bar 的整条长度代表 contextWindow（不是已用量）。第一版按「已用量」归一，
    // 结果 fresh+cached 吃掉 100% 宽度、剩余段宽度为 0（实测 jh-mp-rest:0），
    // 和原生横幅「一小段已用 + 一大段深灰剩余」完全相反。
    const cwSafe = Math.max(cw, 1);
    const usedPct = Math.min(100, used / cwSafe * 100);
    const wBase = hasTurn ? Math.max(lastIn, 1) : Math.max(used, 1);
    const freshW = hasTurn ? usedPct * (fresh / wBase) : usedPct;
    const cachedW = (hasTurn && !cacheOff) ? usedPct * (cached / wBase) : 0;
    // ★ 橙色竖线 / 斜纹段已随网关的渐进压缩一起移除（2026-11-14 用户 m19676/m19677
    // 「快赶紧把你的上下文工具删掉吧，我现在只用原版的压缩工具」「不加开关」）。
    // 网关不再折、不再裁，压缩完全由 Codex 自己按它的原生水位触发；这里再画一条
    // 「渐进压缩 35%」就是假信息 —— 那条线在界面上指着的东西根本不会发生。
    // 图例因此回到两条：新增输入 / 缓存命中。
    return '<div class="jh-mp-head">' +
        '<div><span class="jh-mp-used">' + fmtTok(used) + '</span>' +
        '<span class="jh-mp-cw">/ ' + fmtTok(cw) + ' tokens</span></div>' +
        '<div><span class="jh-mp-pct">' + pct.toFixed(1) + '%</span>' +
        '<span class="jh-mp-pctlbl">上下文已用</span></div>' +
      '</div>' +
      '<div class="jh-mp-bar">' +
        '<div class="jh-mp-fresh" style="width:' + freshW.toFixed(2) + '%"></div>' +
        '<div class="jh-mp-cached" style="width:' + cachedW.toFixed(2) + '%"></div>' +
        '<div class="jh-mp-rest"></div>' +
      '</div>' +
      '<div class="jh-mp-leg">' +
        '<span><i style="background:var(--app-color-icon-accent, rgb(100,164,224))"></i>新增输入 <b>' + (hasTurn ? fmtTok(fresh) : '—') + '</b></span>' +
        '<span><i style="background:color-mix(in srgb, var(--app-color-icon-accent, rgb(100,164,224)) 42%, transparent)"></i>缓存命中 <b>' + (hasTurn && !cacheOff ? fmtTok(cached) : '—') + '</b></span>' +
        // 「剩余 821k」这条图例在原处被去掉（用户 m18971：剩余多少看进度条右边那段
        // 深灰就知道），当时由「渐进压缩 35%」顶位；现在渐进压缩整套已删（m19676/
        // m19677），那条也一并去掉，图例就是两条。
      '</div>';
  }

  function placeMeterPop() {
    const pop = document.getElementById(MPOP_ID);
    const ring = document.getElementById(METER_ID + '-ring');
    if (!pop || !ring) return;
    const M = 8;
    const vw = window.innerWidth, vh = window.innerHeight;
    const r = ring.getBoundingClientRect();
    const w = pop.offsetWidth || 396;
    const h = pop.offsetHeight || 120;
    let left = Math.round((r.left + r.right) / 2 - w / 2);
    left = Math.min(Math.max(M, left), Math.max(M, vw - M - w));
    let bottom = Math.round(vh - r.top + 10);
    bottom = Math.min(Math.max(M, bottom), Math.max(M, vh - M - h));
    pop.style.left = left + 'px';
    pop.style.bottom = bottom + 'px';
  }

  function renderMeterPop() {
    const pop = document.getElementById(MPOP_ID);
    if (!pop) return;
    pop.innerHTML = meterPopHTML();
    placeMeterPop();
  }

  function toggleMeterPop() {
    let pop = document.getElementById(MPOP_ID);
    if (pop && pop.classList.contains('jh-open')) { closeMeterPop(); return; }
    if (!pop) {
      pop = document.createElement('div');
      pop.id = MPOP_ID;
      document.body.appendChild(pop);
    }
    pop.innerHTML = meterPopHTML();
    placeMeterPop();
    pop.classList.add('jh-open');
    placeMeterPop();
  }

  function closeMeterPop() {
    const pop = document.getElementById(MPOP_ID);
    if (pop) pop.classList.remove('jh-open');
  }

  // 页面上「当前选中的会话」的 id。
  // 为什么要它（用户 m17314「左边的 token 总量又变成了 8.43m 不变了」）：
  // 网关只在**收到请求**时才知道当前会话是哪个（client_metadata.thread_id）。
  // 用户切回旧对话但没打字，网关就还认着后开那个会话，指标条一直读那份 rollout，
  // 数字停在它的最后值再也不动。侧栏里 `data-app-action-sidebar-thread-selected="true"`
  // 那一行的 id 才是界面上真正在看的会话，把它带给网关，让网关按它选 rollout。
  // 定位不到（新会话空态 / 侧栏还没渲染）就返回空串，网关保持原判断。
  //
  // ★ 必须原样带前缀上报（用户 m20348「已经工作一段时间的会话的数据显示还是和新会话一样」）：
  // Codex 新建对话时侧栏 id 是 `local:client-new-thread:<uuid4>`，那个 uuid 只在客户端
  // 内存里，磁盘上永远没有同名 rollout；以前这里用正则只抠出 uuid 传过去，网关拿去匹配
  // 文件名永远匹配不到 ⇒ 面板判定「新会话」，一路显示「—」。
  // 现在把完整 id 交出去，由网关按前缀区分「草稿」与「真名」。
  // ★ 侧栏会同时留两个 selected=true 的节点（一个隐藏的旧栏），querySelector
  // 取的永远是第一个 —— 它可能是隐藏的那个。这里改成「优先可见的那个」。
  function currentUiThread() {
    try {
      const all = document.querySelectorAll('[data-app-action-sidebar-thread-selected="true"]');
      let fallback = '';
      for (let i = 0; i < all.length; i++) {
        const id = all[i].getAttribute('data-app-action-sidebar-thread-id') || '';
        if (!id) continue;
        if (isVisibleEl(all[i])) return id;
        if (!fallback) fallback = id;
      }
      return fallback;
    } catch (e) {
      return '';
    }
  }

  // ★ 侧栏一个选中项都没有 = 界面停在新会话空态（用户 m26136）。
  // 这时必须显式告诉网关，不能什么都不带 —— 不带的话网关沿用 _thread["ui"]
  // （上一个会话），指标条就读着上个会话的 rollout 继续显示它的 Σ / tok/s。
  const NEW_CHAT_TAG = '__new-chat__';
  function withThread(url) {
    const t = currentUiThread() || NEW_CHAT_TAG;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'thread=' + encodeURIComponent(t);
  }

  // ★ 会话级端点（state / usage）必须问网关 8327，不能问 daemon。
  //   daemon 只读本地文件：/jethub/usage 不产出 session（上下文占用、缓存上报
  //   标志、会话累计 token），/jethub/state 不产出 badModels / lastError /
  //   contextWindow —— 走它指标条整块是灰的「—」，坏模型也不标灰（用户 m30477
  //   「这个会话的仪表始终是灰色无数据」）。网关没起时才退回 daemon 的降级版本。
  //   用量面板的 /jethub/daily 仍只走 DATA_API，与「不依赖反代插件」不冲突。
  function fetchRuntime(path, opt, withTid) {
    const gw = withTid ? withThread(GATEWAY + path) : GATEWAY + path;
    return fetch(gw, opt).then(function (r) {
      if (!r.ok) throw new Error('gateway ' + r.status);
      return r;
    }).catch(function (e) {
      // 被超时中断就别再试第二家，省得把 abort 传下去
      if (e && e.name === 'AbortError') throw e;
      const dp = withTid ? withThread(API + path) : API + path;
      console.warn('[jethub] gateway ' + path + ' 失败，回落 daemon:', e && (e.message || e));
      return fetch(dp, opt);
    });
  }

  // 拉一次 /jethub/usage 刷新指标（面板没挂上就顺手重挂）
  //
  // ★ 2026-11-18 用户 m25973：改成「每请求模型响应一次的开始或结束瞬间采集」。
  //
  // 为什么不再 3 秒一次：tok/s 与上下文占用本来就不是连续变化的量 —— 网关每轮
  // `response.completed` 才往 jethub-usage.json 写一条（record_usage），上下文也只在
  // rollout 落盘 token_count 时才更新；而 build_usage() 算的还是最近 8 轮加权。
  // 3 秒轮询里绝大多数采样都在读同一份数据，纯浪费。真正需要的只有两个时刻：
  // 一次响应开始、一次响应结束。
  function meterTick() {
    try {
        // ★ 2026-11-15 用户 m20790「数据面板没了」：以前只判「节点在不在」，可是新对话页
        // 会留着上一套 0×0 的 composer，节点还在里面躺着 —— 于是永远不重挂、肉眼看不见。
        // 现在要求「在 + 真的占位可见」，任一不满足就重建。
        const _bar = document.getElementById(METER_ID);
        if (!_bar || !isVisibleEl(_bar)) mountMeter();
        // ★ 必须带超时：8327 一旦卡住（或网关被重启、连接挂起），没有超时的 fetch
        // 会让这个 promise 永远不 resolve，指标条就定在最后一帧不动，看起来像「坏了」；
        // 而且 3 秒一次的 interval 会不断堆积 pending 请求。
        // 页面不可见时直接跳过：切回前台自然会有下一轮，不必在后台空烧。
        if (document.visibilityState === 'hidden') return;
        const ac = new AbortController();
        const timer = setTimeout(function () { try { ac.abort(); } catch (e) {} }, 5000);
        fetchRuntime('/jethub/usage', { signal: ac.signal, cache: 'no-store' }, true)
          .then(function (r) { return r.json(); })
          .then(function (u) {
            clearTimeout(timer);
            if (data) data.sessionUsage = u.session || null;
            window.__jhUsage = u;
            _leAt.usage = Date.now();
            renderMeter();
          })
          .catch(function () { clearTimeout(timer); });
    } catch (e) {}
  }

  // 生成中判定：Composer 里那个 `button[aria-label="停止"]` 只在生成时存在
  // （CDP 实测确认，不是常驻静态按钮）。它出现 = 回合开始，它消失 = 回合结束。
  const GEN_SEL = 'button[aria-label="\u505c\u6b62"]';
  let _genOn = false;

  // 拉一次，再按给定毫秒数补拉 —— 回合刚结束时网关写 usage、rollout 写
  // token_count 都有几十到几百毫秒延迟，只拉一次常常读到旧值。
  function kickMeter(delays) {
    const run = function (ms) {
      setTimeout(function () { try { meterTick(); } catch (e) {} }, ms);
    };
    run(0);
    (delays || []).forEach(run);
  }

  // 只做「检测」，不轮询数据：400ms 查一次 querySelector，代价可忽略；
  // 真正发请求只发生在状态翻转的那两次。
  //
  // ★ 2026-11-18 补第三个采样时机：**切换会话**。
  // 原来只认「停止按钮出现/消失」，可是从新会话切回旧会话既不是回合开始也不是
  // 回合结束 ⇒ 指标条要等最长 15 秒的兜底轮询才刷新（实测：点回旧会话立刻读还是
  // 「Σ —」，十几秒后才变回 119.4M）。这里顺带记 currentUiThread()，一变就采。
  let _lastTid = null;
  function watchGeneration() {
    if (watchGeneration._on) return;
    watchGeneration._on = true;
    const _wt = setInterval(function () {
      let on = false;
      try { on = !!document.querySelector(GEN_SEL); } catch (e) { on = false; }
      // 会话切换：与生成状态无关，单独判（切会话时停止按钮通常是 false→false）
      let tid = '';
      try { tid = currentUiThread() || NEW_CHAT_TAG; } catch (e) { tid = ''; }
      if (tid !== _lastTid) {
        _lastTid = tid;
        // 让 _genOn 跟着当前 DOM 重置，避免切换会话时漏判成一次「回合结束」
        _genOn = on;
        kickMeter([0, 700, 2200]);
        return;
      }
      if (on === _genOn) return;
      _genOn = on;
      // 开始：立刻采一次（本轮的起点）
      // 结束：立刻 + 0.9s + 2.5s 各采一次
      if (on) kickMeter([600]);
      else kickMeter([900, 2500]);
    }, 400);
    window.__jhWatchTimer = _wt;
  }

  function startMeter() {
    if (meterTimer) return;
    // ★ 单实例锁：这个脚本是 daemon 用 eval 注入的，重注入会再跑一遍
    // boot()，而 meterTimer 是闭包变量 —— 新闭包里它又是 null，于是叠了好几套
    // 定时器（实测：一秒内发了 6 次 /jethub/usage）。改用 window 上的
    // 全局扁，并把旧定时器清掉，保证页面上永远只有一套。
    try {
      if (window.__jhMeterTimer) { clearInterval(window.__jhMeterTimer); window.__jhMeterTimer = null; }
      if (window.__jhWatchTimer) { clearInterval(window.__jhWatchTimer); window.__jhWatchTimer = null; }
    } catch (e) {}
    meterTick();
    // 兜底：万一「停止」按钮的判定漏了（版本改版 / 语音输入 / 后台回合），
    // 15 秒后仍会自愈一次，不会变成「永远不刷新」。
    meterTimer = setInterval(meterTick, 15000);
    window.__jhMeterTimer = meterTimer;
    watchGeneration();
  }

  function hookComposer() {
    if (window.__jethubHooked) return;
    window.__jethubHooked = true;
    const handler = function (e) {
      const btn = findComposerModelBtn();
      if (!btn) return;
      const t = e.target;
      if (!(btn === t || btn.contains(t))) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      // 自己处理开关，不依赖其它监听器（stopImmediatePropagation 会把它挡掉）
      if (e.type === 'click') {
        const p = document.getElementById(PANEL_ID);
        const was = !!(p && p.classList.contains('jh-open'));
        try { (window.__jhClick = window.__jhClick || []).push({was:was, tgt:(t.tagName||'')+'.'+(t.className||'').toString().slice(0,40)}); } catch(_){}
        if (was) closePanel(); else openAt(btn);
      }
    };
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click',
     'touchstart', 'touchend', 'contextmenu'].forEach(function (ev) {
      document.addEventListener(ev, handler, true);
    });
    // 悬停类事件也拦掉，否则应用会弹「推理强度快速调节卡」
    var hoverGuard = function (e) {
      var btn = findComposerModelBtn();
      if (!btn) return;
      var t = e.target;
      if (!(btn === t || (t && btn.contains(t)))) return;
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    };
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove'].forEach(function (ev) {
      document.addEventListener(ev, hoverGuard, true);
    });
  }

  // 原生推理强度浮层一律隐藏（含菜单、hover 卡、滑块面板），保证与插件面板互斥
  // 清掉历史版本可能误盖在 composer 祖先上的内联 display:none
  // （2026-11-16 用户 m21972：旧判据把 div.footer-A8ZvKV 罩了，输入框整块消失）
  function healComposerHiders() {
    var root = document.querySelector('[class*="ComposerLayoutRoot"]');
    if (!root) return;
    for (var n = root.parentElement; n && n.nodeType === 1; n = n.parentElement) {
      var s = n.getAttribute('style') || '';
      if (/display\s*:\s*none/.test(s)) {
        n.style.removeProperty('display');
        n.removeAttribute('data-jh-hid');
      }
      if (n === document.body) break;
    }
  }

  function suppressNativeEffort() {
    if (window.__jhNativeGuard) return;
    window.__jhNativeGuard = true;
    var _killAt = 0;
    var kill = function () {
      // ★ 性能（用户 m31620「滚一下卡到极致」）：原来这里每次都
      //   querySelectorAll('div,section,[role="menu"],[data-radix-popper-content-wrapper]')，
      //   整页上万节点、再逐个 el.querySelector 三连。CPU profile 实测
      //   querySelector 占 19.8%（1248ms/6.3s），是本插件自伤的第一大头。
      //   现在：250ms 节流 + 先扫范围极小的 popper 容器，空了就早退。
      var nowK = Date.now();
      if (nowK - _killAt < 250) return;
      _killAt = nowK;
      // 自愈：只回收「自己盖过」且现在发现里面裹着输入框的那些
      // （2026-11-16 用户 m21972：面板曾把 div.footer-A8ZvKV 当成强度浮层藏掉，
      //  整个 composer 跟着 0x0，输入框「消失」。盖过的都打 data-jh-hid 标记。）
      var marked = document.querySelectorAll('[data-jh-hid]');
      for (var j = 0; j < marked.length; j++) {
        var m = marked[j];
        if (m.querySelector('[class*="ComposerLayout"],[contenteditable="true"],[class*="ProseMirror"]')) {
          m.style.removeProperty('display');
          m.removeAttribute('data-jh-hid');
        }
      }
      // 原生强度浮层只可能是 popper / menu / dropdown，先只看这一批（通常 0~3 个）
      var nodes = document.querySelectorAll(
        '[role="menu"],[data-radix-popper-content-wrapper],[class*="popper"],[class*="popover"],[class*="dropdown"]');
      if (!nodes.length) {
        var bb = findComposerModelBtn();
        if (bb && bb.getAttribute('aria-expanded') === 'true') bb.setAttribute('aria-expanded', 'false');
        return;
      }
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (el.id === PANEL_ID || el.id === ACC_ID) continue;
        // ★ 硬闸：里面有输入框的容器一律不碰。原生强度浮层是叶子级小卡，绝不会
        // 裹着 composer；反之线一宽就会把整个输入框区域一起罩掉。
        if (el.querySelector('[class*="ComposerLayout"],[contenteditable="true"],[class*="ProseMirror"]')) continue;
        if (el.children.length > 8) continue;
        var t = el.textContent || '';
        if (t.length > 200) continue;
        var hasSel = t.indexOf('选择推理强度') >= 0;
        var hasSlider = t.indexOf('自定义') >= 0 && t.indexOf('极低') >= 0;
        if (!hasSel && !hasSlider) continue;
        var st = getComputedStyle(el);
        if (st.position !== 'fixed' && st.position !== 'absolute') continue;
        var r = el.getBoundingClientRect();
        if (r.width < 60 || r.width > 520 || r.height < 24 || r.height > 420) continue;
        if (el.contains(document.getElementById(PANEL_ID))) continue;
        el.setAttribute('data-jh-hid', '1');
        el.style.setProperty('display', 'none', 'important');
      }
      var b = findComposerModelBtn();
      if (b && b.getAttribute('aria-expanded') === 'true') b.setAttribute('aria-expanded', 'false');
    };
    kill();
    try {
      // ★ 性能：原来还带 attributes:true + attributeFilter:['data-state','style','aria-expanded']。
      //   style 属性在 React 每帧都会被改 → 全树 observer 每次都回调 kill()。
      //   原生浮层出现必然伴随 childList 变化（节点插入），只看 childList 就够。
      new MutationObserver(kill).observe(document.body, {
        childList: true, subtree: true
      });
    } catch (e) {}
    if (!window.__jhNativeTimer) window.__jhNativeTimer = setInterval(kill, 800);
  }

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

  // ---------- 注入样式 + 守节点 ----------
  // ---------- 用量面板实现 ----------
  function uLoad() {
    if (uBusy) return Promise.resolve(uData);
    uBusy = true;
    // 用户 m26822：这个功能完全不许依赖反代插件。
    // 账本由常驻 daemon 用 node 的 fs 读，它在 8412 开一个只读接口，只在打开时取一次。
    return fetch(DATA_API + '/jethub/daily', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var cutoff = Date.now() - USAGE_MAX_AGE_DAYS * 86400000;
        var days = (j && j.days ? j.days : []).filter(function (d) {
          var t = Date.parse(d.day + 'T00:00:00+08:00');
          return isFinite(t) && t >= cutoff;
        });
        uData = { ok: !!(j && j.ok), days: days, error: (j && j.error) || '' };
        uBusy = false;
        return uData;
      })
      .catch(function (e) {
        uData = { ok: false, days: [], error: String(e) };
        uBusy = false;
        return uData;
      });
  }

  function fmtDur(ms) {
    ms = Math.max(0, Number(ms) || 0);
    var s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm';
    var h = Math.floor(m / 60), mm = m % 60;
    return mm ? h + 'h' + mm + 'm' : h + 'h';
  }

  function fmtMD(day) {
    var p = String(day || '').split('-');
    return p.length === 3 ? (Number(p[1]) + '.' + Number(p[2])) : String(day || '');
  }

  function uSum(days) {
    var t = { total: 0, input: 0, cacheRead: 0, reply: 0, reason: 0, ttftMs: 0, genMs: 0, requests: 0 };
    var keys = Object.keys(t);
    for (var i = 0; i < days.length; i++) {
      for (var k = 0; k < keys.length; k++) {
        t[keys[k]] += Number(days[i][keys[k]]) || 0;
      }
    }
    return t;
  }

  function uBars(days, grid) {
    if (!days || !days.length) return '<div class="jh-u-empty">没有数据</div>';
    var max = 0, i;
    for (i = 0; i < days.length; i++) if (days[i].total > max) max = days[i].total;
    if (!max) max = 1;
    var cols = '', ax = '';
    for (i = 0; i < days.length; i++) {
      var d = days[i];
      var pct = Math.max(1.5, d.total / max * 100);
      var hi = d.total === max;
      cols += '<div class="jh-u-col">'
        + '<div class="jh-u-top">' + fmtTok(d.total) + '</div>'
        + '<div class="jh-u-bar' + (hi ? ' jh-u-hi' : '') + '" style="height:calc((100% - 16px) * '
        + (pct / 100).toFixed(4) + ')"></div>'
        + (grid ? '<div class="jh-u-day">' + fmtMD(d.day) + '</div>' : '')
        + '</div>';
      if (!grid) ax += '<span>' + fmtMD(d.day) + '</span>';
    }
    if (grid) return '<div class="jh-u-grid">' + cols + '</div>';
    return '<div class="jh-u-chart">' + cols + '</div><div class="jh-u-ax">' + ax + '</div>';
  }

  function uDonut(items, centerTop, centerSub) {
    var tot = 0, i;
    for (i = 0; i < items.length; i++) tot += Number(items[i].v) || 0;
    if (!tot) tot = 1;
    var segs = '', acc = 0, leg = '';
    // 圆环几何：半径 19.1（保持），环带 4.5（3.6 × 1.25）。
    // 半径决定圆的大小，笔画只决定环带粗细 —— 两者独立。
    var DR = 19.1, DS = 4.5;   // 环带 = 3.6 × 1.25；半径不动
    for (i = 0; i < items.length; i++) {
      var it = items[i];
      var v = Number(it.v) || 0;
      if (v <= 0) continue;
      var pct = v / tot * 100;
      var color = it.c || U_PAL[i % U_PAL.length];
      segs += '<circle cx="21" cy="21" r="' + DR + '" fill="none" stroke="' + color
        + '" stroke-width="' + DS + '" pathLength="100" stroke-dasharray="' + pct.toFixed(3) + ' '
        + (100 - pct).toFixed(3) + '" stroke-dashoffset="' + (-acc).toFixed(3) + '"></circle>';
      acc += pct;
      leg += '<div><i style="background:' + color + '"></i><span>' + it.k + '</span><b>'
        + (it.txt || (Math.round(pct * 10) / 10 + '%')) + '</b></div>';
    }
    return '<div class="jh-u-donut"><svg viewBox="0 0 42 42">'
      + '<circle cx="21" cy="21" r="' + DR + '" fill="none" stroke="rgba(252,252,252,.09)" stroke-width="' + DS + '"></circle>'
      + segs + '</svg><div class="jh-u-hole"><b>' + centerTop + '</b><span>' + centerSub + '</span></div></div>'
      + '<div class="jh-u-leg">' + leg + '</div>';
  }

  function uBodyHTML() {
    var d = uData;
    if (!d) return '<div class="jh-u-empty">加载中…</div>';
    if (!d.ok) return '<div class="jh-u-empty">读不到账本' + (d.error ? '：' + d.error : '') + '</div>';
    if (!d.days.length) return '<div class="jh-u-empty">账本里还没有数据</div>';
    var recent = d.days.slice(-10);   // 用户要求：只显示最近 10 天（原来 14）
    var s = uSum(recent);
    var tokTotal = s.input + s.cacheRead + s.reply + s.reason;
    var tok = uDonut([
      { k: '缓存输入', v: s.input },
      { k: '缓存命中', v: s.cacheRead },
      { k: '模型回复', v: s.reply },
      { k: '模型思考', v: s.reason }
    ], fmtTok(tokTotal), '近 14 天');
    var tm = s.ttftMs + s.genMs;
    var dur = uDonut([
      { k: '模型等待', v: s.ttftMs, c: U_PAL[4], txt: fmtDur(s.ttftMs) },
      { k: '模型回复', v: s.genMs, c: U_PAL[2], txt: fmtDur(s.genMs) }
    ], fmtDur(tm), '累计耗时');
    return uBars(recent, false)
      + '<div class="jh-u-rings">'
      + '<div class="jh-u-card"><div class="jh-u-ct">Token 统计</div>' + tok + '</div>'
      + '<div class="jh-u-card"><div class="jh-u-ct">耗时统计</div>' + dur + '</div>'
      + '</div>';
  }

  function uMonths() {
    var set = {}, out = [];
    var days = (uData && uData.days) ? uData.days : [];
    for (var i = 0; i < days.length; i++) {
      var m = String(days[i].day).slice(0, 7);
      if (m && !set[m]) { set[m] = 1; out.push(m); }
    }
    out.sort();
    out.reverse();
    return out;
  }

  function uBigHTML() {
    if (!uData) return '<div class="jh-u-empty">加载中…</div>';
    if (!uData.ok) return '<div class="jh-u-empty">读不到账本' + (uData.error ? '：' + uData.error : '') + '</div>';
    var months = uMonths();
    if (!months.length) return '<div class="jh-u-empty">账本里还没有数据</div>';
    var m = window.__jhUMonth;
    if (!m || months.indexOf(m) < 0) { m = months[0]; window.__jhUMonth = m; }
    var days = [], i;
    for (i = 0; i < uData.days.length; i++) {
      if (String(uData.days[i].day).slice(0, 7) === m) days.push(uData.days[i]);
    }
    var opts = '';
    for (i = 0; i < months.length; i++) {
      opts += '<option value="' + months[i] + '"' + (months[i] === m ? ' selected' : '') + '>'
        + months[i].replace('-', ' 年 ') + ' 月</option>';
    }
    var s = uSum(days);
    return '<div class="jh-u-sel"><span>月份</span>'
      + '<select id="jethub-u-month">' + opts + '</select>'
      + '<span>' + days.length + ' 天 · 合计 ' + fmtTok(s.total) + '</span></div>'
      + uBars(days, true);
  }

  function uEnsure() {
    var el = document.getElementById(USAGE_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = USAGE_ID;
    document.body.appendChild(el);
    return el;
  }

  function uRender() {
    var el = uEnsure();
    // 深一级 = 同一块面板换内容，进之前把紧凑态的真实高度记下来，出来时钉住，
    // 否则月表内容少会把面板压扁（实测 496 → 321），看着像换了一块面板。
    if (!uBig && el.classList.contains('jh-open') && el.offsetHeight > 120) {
      window.__jhUCompactH = el.offsetHeight;
    }
    el.classList.add('jh-open');
    // 月视图是「面板里深入一级」，不是新窗口：尺寸/位置完全不动，只换内容
    el.classList.toggle('jh-deep', !!uBig);
    el.classList.remove('jh-big');
    // 钉死高度：深一级沿用紧凑态高度，回到紧凑态则交还给内容
    if (uBig && window.__jhUCompactH) {
      el.style.height = window.__jhUCompactH + 'px';
    } else {
      el.style.height = '';
    }
    el.innerHTML = '<div class="jh-u-head">'
      + (uBig
        ? '<span class="jh-u-back" id="jethub-u-back" title="返回">' + U_ICON_BACK + '</span>'
        : '')
      + '<span class="jh-u-title">' + (uBig ? '用量历史' : '用量') + '</span>'
      + '<div class="jh-u-acts">'
      + (uBig ? '' :
        '<span class="jh-u-ico" id="jethub-u-grid" title="全部历史">' + U_ICON_GRID + '</span>')
      + '</div></div>'
      + '<div class="jh-u-body">' + (uBig ? uBigHTML() : uBodyHTML()) + '</div>';

    var g = document.getElementById('jethub-u-grid');
    if (g) {
      g.onclick = function (e) {
        e.stopPropagation();
        uBig = true;
        uRender();          // 位置不动，所以不重排
      };
    }
    var bk = document.getElementById('jethub-u-back');
    if (bk) {
      bk.onclick = function (e) {
        e.stopPropagation();
        uBig = false;
        uRender();
      };
    }
    var ms = document.getElementById('jethub-u-month');
    if (ms) {
      ms.onchange = function () {
        window.__jhUMonth = ms.value;
        uRender();   // 点开某个月才渲染该月（防以后数据撑爆卡顿）
      };
    }
  }

  // 用量面板贴在 Codex Model 面板左侧、底边对齐、间隙 8px（用户 m26628）。
  // 展开态（田字）才回到窗口居中，因为它要占满整窗宽度。
  function placeUsage() {
    var el = document.getElementById(USAGE_ID);
    if (!el) return;
    // 尺寸按用户要求缩到原来一半：782 → 392（宽），高由内容与 maxHeight 决定
    var M = 8, GAP = 8, DESK_W = 392, MIN_W = 288;
    var vw = window.innerWidth, vh = window.innerHeight;
    // 深一级（月视图）与紧凑态共用同一块面板，位置尺寸完全一致，所以没有单独分支。
    // ★ 锚点＝侧栏那个「极小的图标」＝本插件的三层菱形入口（用户 m26830 明确）。
    // 不是账号面板、也不是模型选择面板；账号面板允许和用量面板互相压着，谁也不推谁。
    // 图标外层 wrap 是 display:contents，它的 rect 恒为 0×0 —— 必须量里面的 button
    var anchorWrap = document.getElementById(CTX_ENTRY_ID) || document.getElementById(ENTRY_ID);
    var anchor = anchorWrap ? (anchorWrap.querySelector('button') || anchorWrap) : null;
    var ar = null;
    if (anchor && isVisibleEl(anchor)) ar = anchor.getBoundingClientRect();
    if (!ar) ar = { left: 60, right: 112, top: 0, bottom: vh, width: 52, height: vh };

    // 贴着图标右侧 8px 起，宽度固定为 DESK_W（半宽），窄窗口才压缩
    var left = Math.round(ar.right + GAP);
    var maxAllowed = vw - M - left;
    var w = Math.min(DESK_W, Math.max(MIN_W, maxAllowed));
    if (left + w > vw - M) left = Math.max(M, vw - M - w);
    el.style.width = w + 'px';
    el.style.maxWidth = (vw - M * 2) + 'px';

    el.style.maxHeight = Math.max(240, vh - M * 2) + 'px';
    // 深一级：把高度钉回紧凑态（必须在 maxHeight 之后设，否则会被盖掉）
    if (uBig && window.__jhUCompactH) el.style.height = window.__jhUCompactH + 'px';
    // 竖向：顶边与图标顶边对齐（居中会被夹到视口顶，看着反而脱离图标）。
    // 必须先设好 maxHeight 再量 offsetHeight，否则用估算值会把面板顶出屏幕（实测过 -188px）。
    var h = el.offsetHeight || 248;
    // 面板整体向下挪一点（用户要求：柱子变高后整体下移，别中心偏移得太多）
    var top = Math.round(ar.top + 28);
    top = Math.min(Math.max(M, top), Math.max(M, vh - M - h));
    el.style.top = top + 'px';
    el.style.bottom = 'auto';
    el.style.left = left + 'px';
  }

  // 用量面板是否正开着（账号面板底栏按钮的高亮态、点击开关都靠它）
  function uOpen() {
    var el = document.getElementById(USAGE_ID);
    return !!(el && el.classList.contains('jh-open'));
  }

  function openUsage() {
    uBig = false;
    window.__jhUMonth = null;
    // 显式意图位：异步取数回来后靠它判断「还要不要画」。
    // 之前这里没置位，导致 .then 里被守卫挡掉，面板永远停在「加载中」。
    window.__jhUsageWantOpen = true;
    // 账号面板和用量面板都从侧栏那个小图标旁展开，同时开会叠在一起 —— 开用量就收起账号面板
    if (document.getElementById(ACC_ID)) closeAccounts();
    uEnsure().classList.add('jh-open');
    uRender();                                   // 先出「加载中…」
    placeUsage();
    uLoad().then(function () {
      // 只有用户仍希望它开着才重画（关闭后异步回来的数据不许复活面板）
      if (!window.__jhUsageWantOpen) return;
      uRender();
      placeUsage();
    });
  }

  function closeUsage() {
    window.__jhUsageWantOpen = false;
    var el = document.getElementById(USAGE_ID);
    if (!el) return;
    el.classList.remove('jh-open', 'jh-big', 'jh-deep');
    el.style.height = '';
    el.style.display = '';     // 交回 CSS（.jh-open 决定显隐），别留内联残留
  }

  function ensureStyle() {
    // 版本不一致就重写内容 —— 原来只判存在就 return，改了 CSS 永远不会生效（踩过）。
    const ver = 'v' + PANEL_VER;
    let st = document.getElementById('jethub-style');
    if (st && st.getAttribute('data-ver') === ver) return;
    if (!st) {
      st = document.createElement('style');
      st.id = 'jethub-style';
      document.head.appendChild(st);
    }
    st.setAttribute('data-ver', ver);
    st.textContent = CSS;
  }

  function boot() {
    const stale = document.getElementById(ENTRY_ID);
    if (stale) stale.remove();
    ensureStyle();
    hookComposer();
    const ok = mountEntry();
    if (!ok) {
      setTimeout(boot, 800);
      return;
    }
    // React 重渲染可能冲掉节点，盯着重新插
    // ★ 性能：这个 observer 盯的是整棵 body，滚动时每帧都会回调几十次。
    // 回调里原来每次都跑 isVisibleEl（50 层祖先 getComputedStyle）→ 每帧 130 次强制样式重算。
    // 现在把「可见性检查」这半部分节流到 700ms：拿不到节点时立刻补挂（便宜），
    // 只有「节点在但不可见」这种需要计算的判断才进节流窗口。
    let _visAt = 0;
    const mo = new MutationObserver(function () {
      if (!window.__jethubHooked) hookComposer();
      if (!document.getElementById(ENTRY_ID)) {
        ensureStyle();
        mountEntry();
      }
      const _mbar = document.getElementById(METER_ID);
      if (!_mbar) { mountMeter(); return; }
      const now = Date.now();
      if (now - _visAt < 700) return;
      _visAt = now;
      if (!isVisibleEl(_mbar)) mountMeter();
    });
    mo.observe(document.body, { childList: true, subtree: true });
    hookGlobalClick();
    hookViewport();
    killShortcutTip();
    // 先卸掉旧版本可能误盖在 composer 祖先上的内联 display:none，
    // 再启动「原生浮层抑制」（2026-11-16 用户 m21972 输入框消失事故）
    healComposerHiders();
    suppressNativeEffort();
    mountMeter();
    startMeter();
    window.__jethub = { mounted: true, refresh: refresh, toggle: togglePanel, version: PANEL_VER };
    // ★ 必须先拉一次数据：startTriggerGuard 里 `if (!data || !data.selection...) return;`
    // 而 data 只在 refresh()/refreshLite() 里赋值，refresh() 在面板未打开时会抛
    // （`panel.querySelector` 为 null）—— 结果就是巡检永远空转，输入框上的模型名/强度
    // 从不被同步（用户 m15737「off 和 on 都空着」就是这一步没跑起来）。
    refreshLite().then(syncTrigger).catch(function () {});
    startRestoreObserver();
    startStatePoll();
    startTriggerGuard();
  }

  // 轻量取数：只为了拿 selection，不碰面板 DOM（面板没打开时 refresh() 会抛）
  function refreshLite() {
    return getState(6000)
      .then(function (s) { data = s; window.__jhData = s; _leAt.state = Date.now(); return s; });
  }

  // 输入框右下角的模型名/强度文字会被应用自身的重渲染改回官方值（用户 m05171 报的
  // 「选的是 minimax 却显示 ds」「点开列表才刷回来」就是这种不同步）。
  // 两道防线：
  //   ① 即时 —— RESTORE_OBS 盯着 composer 区域，React 一改写就同步写回（原来只靠 1.5 秒
  //      轮询，最快也要 1.5 秒才恢复，用户 m16719 看到的就是「有时候都没刷新」）；
  //   ② 兜底 —— startTriggerGuard 低频巡检，恢复「网关数据本身变了」（别处切了模型）。
  function startRestoreObserver() {
    if (window.__jhRestoreObs) return;
    var pending = false;
    var obs = new MutationObserver(function () {
      if (pending) return;
      var t = null;
      try { t = findComposerModelBtn(); } catch (e) {}
      if (!t) return;
      pending = true;
      // 微任务里写回：此时 React 本轮 DOM 变更已落地，不会再打架
      Promise.resolve().then(function () {
        pending = false;
        try { syncTrigger(); } catch (e) {}
      });
    });
    // 只盯 composer 底栏，别盯整棵树（整棵树的变更量太大，等于每帧都跑一遍）
    try {
      var footer = document.querySelector('[class*="ComposerLayoutFooter"]') || document.body;
      // ★ 性能：class/style 每秒被 React 改上百次，每次都要跑 findComposerModelBtn → 整页 querySelectorAll。
    // 只留 characterData（模型名的文字变化）+ childList，足够覆盖「React 把字改回去」的场景。
    obs.observe(footer, { childList: true, subtree: true, characterData: true });
      window.__jhRestoreObs = obs;
    } catch (e) {}
  }

  // ★ 定时对账：DOM 巡检只解决「React 把我写的字改回去了」，解决不了「网关里的选择变了
  // 但页面不知道」—— 因为巡检是拿 DOM 跟 data 比，data 一直是旧的，两边天然相等，于是
  // 永远不会重新取数（用户 m16719「有时候都没刷新比如所选模型」的真根因）。
  // 这里独立跑一条低频轮询，无条件重拉 selection；页面不可见时跳过，省得空烧。
  function startStatePoll() {
    if (window.__jhPollTimer) return;
    window.__jhPollTimer = setInterval(function () {
      try {
        if (document.visibilityState === 'hidden') return;
        if (!findComposerModelBtn()) return;
        const before = (data && data.selection && data.selection.full + '/' + data.selection.effort) || '';
        refreshLite().then(function (s) {
          const sel = (s && s.selection) || {};
          const after = (sel.full || '') + '/' + (sel.effort || '');
          if (before === after) return;      // 没变化就别动 DOM，免得多余重绘
          syncTrigger();
          // 面板开着就一并刷新列表（厂商列高亮、当前模型对勾都指着 selection）
          const p = document.getElementById(PANEL_ID);
          if (p && p.classList.contains('jh-open')) {
            try { alignProviderToSelection(s); renderProviders(); renderModels(); renderEfforts(); } catch (e) {}
            const cf = p.querySelector('.jh-cur-full');
            if (cf) cf.textContent = sel.full || '未设置';
          }
        }).catch(function () {});
      } catch (e) {}
    }, 4000);
  }

  function startTriggerGuard() {
    if (window.__jhGuardTimer) return;
    var lastFetch = 0;
    window.__jhGuardTimer = setInterval(function () {
      try {
        if (!data || !data.selection || !data.selection.full) return;
        var want = triggerLabel(data.selection);
        var spans = document.querySelectorAll('span[class*="ModelPickerTriggerModelText"]');
        var bad = false;
        for (var i = 0; i < spans.length; i++) {
          if (!isVisibleEl(spans[i])) continue;
          if (spans[i].textContent !== want) { bad = true; break; }
        }
        // 强度也要巡检：React 每次重渲染都会把我塞进去的 .jh-efftxt 摘掉、把原生 9 层
        // 视窗 display 恢复成 flex（用户 m15737 的现场）。这里一并当不一致处理。
        if (!bad) {
          var labs = document.querySelectorAll('span[class*="ModelPickerTriggerLabel"]');
          for (var j = 0; j < labs.length; j++) {
            var lb = labs[j];
            var hb = lb.closest('button');
            if (hb && !isVisibleEl(hb)) continue;
            var wantEf = EFF_CN[data.selection.effort] || data.selection.effort || '';
            var got = lb.querySelector('.jh-efftxt');
            if (wantEf && (!got || got.textContent !== wantEf)) { bad = true; break; }
            if (!wantEf && got) { bad = true; break; }
          }
        }
        if (!bad) return;
        var now = Date.now();
        if (now - lastFetch < 4000) { syncTrigger(); return; }
        lastFetch = now;
        // refreshLite().then(syncTrigger) 会在数据没变时也重写；直接同步写更快，成本也低
        refreshLite().then(syncTrigger).catch(function () { syncTrigger(); });
      } catch (e) {}
    }, 1500);
  }

  boot();
  return 'injected';
})();
