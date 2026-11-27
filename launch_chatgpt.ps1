# launch_chatgpt.ps1 —— 一键启动 ChatGPT 桌面版
# 流程: 分流代理(1082) -> Jethub 别名网关(8327) -> 启动应用(带 CDP 9333) -> 注入 Jethub 面板
$ErrorActionPreference = 'SilentlyContinue'
if ($PSScriptRoot) { $here = $PSScriptRoot }
else { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
$proxyPort = 1082
$hubPort = 8327
$upPort = 8399   # 独立 Jet Hub 宿主端口（不再依赖 DSH 的 8326）
$cdpPort = 9333
# 脚本都在 code\ 子目录里（仓库布局），WorkingDirectory 与绝对路径都以它为准。
$codeDir = Join-Path $here 'code'
$logDir = Join-Path $here 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
$log = Join-Path $logDir 'launch_chatgpt.log'

function Write-Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -Path $log -Value $line -Encoding UTF8
}

function Test-Port($p) {
    try { $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction Stop; if ($c) { return $true } } catch {}
    return $false
}

function Get-Python {
    # PowerShell 5.1 的 Start-Process 传含中文的绝对路径会按 ANSI 重编码导致路径损坏，
    # 所以这里只用 ASCII 可执行文件 + 中文 WorkingDirectory + 纯 ASCII 相对文件名。
    $py = $null
    $cand = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python314\python.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313\python.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe')
    )
    foreach ($c in $cand) { if (Test-Path $c) { $py = $c; break } }
    if (-not $py) {
        $g = Get-Command python.exe -ErrorAction SilentlyContinue
        if ($g) { $py = $g.Source }
    }
    if (-not (Test-Path $py)) { $py = (Get-Command python.exe -ErrorAction SilentlyContinue).Source }
    return $py
}

function Get-Node {
    $nd = $null
    $cand = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        'D:\nodejs\node.exe'
    )
    foreach ($c in $cand) { if (Test-Path $c) { $nd = $c; break } }
    if (-not $nd) {
        $g = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($g) { $nd = $g.Source }
    }
    if (-not (Test-Path $nd)) { $nd = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }
    return $nd
}

Write-Log "=== 启动请求 ==="
Write-Log "包目录 $here"

if (-not (Test-Path $codeDir)) {
    Write-Log "错误：找不到 $codeDir —— 请把整个包解压后运行，不要只拷 .cmd 和 .ps1"
    Write-Host "找不到 code 目录：$codeDir"
    Write-Host "请把压缩包整体解压后再双击 启动ChatGPT.cmd"
    exit 1
}
foreach ($need in @('jethub_proxy.py', 'standalone_hub.mjs', 'jethub_daemon.js', 'jethub_panel.js')) {
    if (-not (Test-Path (Join-Path $codeDir $need))) {
        Write-Log "错误：缺少 code\$need"
        Write-Host "缺少文件：code\$need"
        exit 1
    }
}

# ---------- 0. 运行时预检（新机器上最常见的两个卡点，先讲清楚再动手） ----------
# 不预检的话，用户只会看到 Start-Process 静默失败、控制台什么都不说。
$pyCheck = Get-Python
if (-not $pyCheck -or -not (Test-Path $pyCheck)) {
    $msg = "没有找到 Python。请先装 Python 3.9 或更高版本（安装时勾选 Add Python to PATH），装完重新双击 启动ChatGPT.cmd。"
    Write-Log "错误：$msg"
    Write-Host $msg
    exit 1
}
$pyVer = & $pyCheck -c "import sys;print('%d.%d'%sys.version_info[:2])" 2>$null
$pyMajor = 0
$pyMinor = 0
if ($pyVer -match '^(\d+)\.(\d+)$') { $pyMajor = [int]$Matches[1]; $pyMinor = [int]$Matches[2] }
if ($pyMajor -lt 3 -or ($pyMajor -eq 3 -and $pyMinor -lt 9)) {
    $msg = "Python 版本太低（检测到 $pyVer，需要 3.9 以上）。升级后重试。"
    Write-Log "错误：$msg"
    Write-Host $msg
    exit 1
}
Write-Log "Python $pyVer -> $pyCheck"

$ndCheck = Get-Node
if (-not $ndCheck -or -not (Test-Path $ndCheck)) {
    $msg = "没有找到 Node.js。请先装 Node.js 22 或更高版本（官网 LTS 安装包即可），装完重新双击 启动ChatGPT.cmd。"
    Write-Log "错误：$msg"
    Write-Host $msg
    exit 1
}
$ndVer = (& $ndCheck -v 2>$null)
$ndMajor = 0
if ($ndVer -match '^v(\d+)\.') { $ndMajor = [int]$Matches[1] }
if ($ndMajor -lt 22) {
    $msg = "Node.js 版本太低（检测到 $ndVer，需要 v22 以上）。升级后重试。"
    Write-Log "错误：$msg"
    Write-Host $msg
    exit 1
}
Write-Log "Node $ndVer -> $ndCheck"

# ---------- 0a. 结束旧的面板守护进程 ----------
# 守护进程有单实例锁（_daemon.pid），旧实例活着时新实例会直接 exit。
# 而守护进程的代码（连接逻辑、注入时机）是启动那一刻读进内存的 —— 不杀它，
# 改了 jethub_daemon.js 也永远不生效，只有 jethub_panel.js 因为是每次
# inject 时现读文件才会更新。所以每次冷启动都要把它一起换掉。
$dnodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'jethub_daemon\.js' })
foreach ($d in $dnodes) {
    try { Stop-Process -Id $d.ProcessId -Force -ErrorAction Stop; Write-Log "已结束旧面板守护 pid=$($d.ProcessId)" } catch {}
}
if ($dnodes.Count -gt 0) { Start-Sleep -Milliseconds 400 }
$lockFile = Join-Path $codeDir '_daemon.pid'
if (Test-Path $lockFile) { Remove-Item $lockFile -Force -ErrorAction SilentlyContinue }

# ---------- 0. 清理残留进程（否则抢单例锁，应用起不来并报 ERR_FAILED -2） ----------
$stale = @('ChatGPT', 'codex', 'codex-computer-use-swift', 'codex-windows-sandbox-service')
foreach ($n in $stale) {
    $ps = @(Get-Process -Name $n -ErrorAction SilentlyContinue)
    if ($ps.Count -gt 0) {
        $ps | Stop-Process -Force -ErrorAction SilentlyContinue
        Write-Log "已结束残留进程 $n x$($ps.Count)"
    }
}
Start-Sleep -Milliseconds 800

# ---------- 0b. 结束旧的常驻服务（关键：否则改了代码也永远跑旧版） ----------
# 8327 网关 / 1082 分流代理是长期驻留的长命进程，"端口在监听就跳过" 的写法
# 会留下一个致命漏洞：源码改了，但进程还是几小时前启动的那份内存镜像。
# 2026-11-14 实测：jethub_proxy.py 改了 6 次、网关 pid 3804 从 14:52 一直活着，
# 中间几次冷启动全都跳过了它，改动一次都没生效过。
# 冷启动本来就把应用整个关掉了，这两个服务一起换掉成本只有 1~2 秒。
function Stop-ScriptHost($scriptName, $exeFilter) {
    # exeFilter 必须分开写：python 脚本查 python.exe/pythonw.exe，node 脚本查 node.exe。
    # 混在一个过滤器里也行，但漏掉 node.exe 会留下一个隐形故障 —— 见下方 $n3 的注释。
    $hits = @(Get-CimInstance Win32_Process -Filter $exeFilter -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match [regex]::Escape($scriptName) })
    foreach ($h in $hits) {
        try { Stop-Process -Id $h.ProcessId -Force -ErrorAction Stop; Write-Log "已结束旧进程 $scriptName pid=$($h.ProcessId)" } catch {}
    }
    return $hits.Count
}

function Stop-NodeScript($scriptName) {
    return Stop-ScriptHost $scriptName "Name='python.exe' OR Name='pythonw.exe'"
}

$n1 = Stop-NodeScript 'jethub_proxy.py'
$n2 = Stop-NodeScript 'split_proxy.py'
# standalone_hub.mjs 跑在 node.exe 里，用 python 的过滤器永远匹配不到 ——
# 2026-11-14 16:37 冷启动就踩了：日志写「独立 Jet Hub 已在运行」，
# 实际 8399 还是 16:07 起的那个旧 node，新代码一次都没跑过。
$n3 = Stop-ScriptHost 'standalone_hub.mjs' "Name='node.exe'"

if ($n3 -gt 0) {
    # 独立宿主占的 8399 是 $upPort，1b 段的 $needsHub 判据看的就是这个端口；
    # 先等它真的释放，否则新进程会撞 EADDRINUSE 后 exit(2)。
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Test-Port $upPort)) { break }
        Start-Sleep -Milliseconds 250
    }
}
if (($n1 + $n2 + $n3) -gt 0) {
    # 等端口真正释放（Stop-Process -Force 之后 TIME_WAIT/句柄释放要一点时间，
    # 否则紧接着 Start-Process 会撞 "每台计算机仅允许一个" 的端口占用）
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Test-Port $hubPort) -and -not (Test-Port $proxyPort) -and -not (Test-Port $upPort)) { break }
        Start-Sleep -Milliseconds 250
    }
}

# ---------- 1. 分流代理 1082 ----------
if (-not (Test-Port $proxyPort)) {
    $py = Get-Python
    if (-not $py -or -not (Test-Path $py)) { Write-Log "错误：找不到 python.exe"; exit 1 }
    Start-Process -FilePath $py -ArgumentList @('split_proxy.py', '--port', "$proxyPort") -WorkingDirectory $codeDir -WindowStyle Hidden
    Write-Log "已后台启动分流代理"
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Port $proxyPort) { break }
    }
    if (Test-Port $proxyPort) { Write-Log "分流代理就绪" } else { Write-Log "警告：分流代理未就绪，界面可能为英文" }
} else {
    Write-Log "分流代理已在运行"
}

# ---------- 1b. 独立 Jet Hub 宿主 ----------
# 这是 8327 网关的上游：等价于 DSH 内的 8326 OpenAI 兼容网关，但只用 _vendor 里的
# 包自举，不需要 DeepSeek Harness 主进程。DSH 开着也不冲突 —— 它占 8326，我们占 8399。
$needsHub = $true
if (Test-Port $upPort) {
    # 端口在听不代表是本脚本起的，也可能被别的程序占着。用 /v1/models 认身份：
    # 401 或 200 都算网关在岗（401 = 没带对 key），连不上才算没有。
    try {
        $null = Invoke-WebRequest "http://127.0.0.1:$upPort/v1/models" -Headers @{ Authorization = 'Bearer probe' } -TimeoutSec 3 -UseBasicParsing
        $needsHub = $false
        Write-Log "独立 Jet Hub 已在运行"
    } catch {
        $code = 0
        if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
        if ($code -eq 401 -or $code -eq 200) { $needsHub = $false; Write-Log "独立 Jet Hub 已在运行" }
    }
}
if ($needsHub) {
    $nd = Get-Node
    if (-not $nd -or -not (Test-Path $nd)) { Write-Log "错误：找不到 node.exe"; exit 1 }
    # 必须用绝对路径 + 手动引号：Start-Process 的 -ArgumentList 不会替含空格的路径加引号，
    # 传 'standalone_hub.mjs' 相对名则依赖 -WorkingDirectory，换目录运行就找不到脚本。
    $hubScript = '"' + (Join-Path $codeDir 'standalone_hub.mjs') + '"'
    Start-Process -FilePath $nd -ArgumentList @($hubScript, '--port', "$upPort") -WorkingDirectory $codeDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'hub.out.log') -RedirectStandardError (Join-Path $logDir 'hub.err.log')
    Write-Log "已后台启动独立 Jet Hub 宿主 ($upPort)"
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Port $upPort) { break }
    }
    if (Test-Port $upPort) { Write-Log "独立 Jet Hub 就绪" } else { Write-Log "警告：独立 Jet Hub 未就绪，模型请求会失败" }
}

# ---------- 2. Jethub 别名网关 8327 ----------
if (-not (Test-Port $hubPort)) {
    $py = Get-Python
    if (-not $py -or -not (Test-Path $py)) { Write-Log "错误：找不到 python.exe"; exit 1 }
    # 上游优先用独立宿主；它没起来就退回 DSH 的 8326，宁可依赖 DSH 也不能让网关裸奔。
    # 判据只看端口在不在听 —— 独立宿主自检失败会自己 exit(3)，端口随即消失。
    $gwUpstream = $upPort
    if (Test-Port $upPort) {
        Start-Process -FilePath $py -ArgumentList @('jethub_proxy.py', '--port', "$hubPort", '--upstream-port', "$upPort") -WorkingDirectory $codeDir -WindowStyle Hidden
    } else {
        $gwUpstream = 8326
        Start-Process -FilePath $py -ArgumentList @('jethub_proxy.py', '--port', "$hubPort") -WorkingDirectory $codeDir -WindowStyle Hidden
        Write-Log "独立宿主不可用，上游回退到默认 8326"
    }
    Write-Log "已后台启动 Jethub 网关（上游 $gwUpstream）"
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Port $hubPort) { break }
    }
    if (Test-Port $hubPort) { Write-Log "Jethub 网关就绪（上游 ${upPort}）" } else { Write-Log "警告：Jethub 网关未就绪，模型请求会失败" }
} else {
    Write-Log "Jethub 网关已在运行"
}

# ---------- 3. 应用是否已经在跑 ----------
$running = @(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue).Count -gt 0
if ($running) {
    Write-Log "应用已运行"
    Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FW {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
}
"@
    $pids = @(Get-Process -Name ChatGPT | ForEach-Object { $_.Id })
    $script:t = [IntPtr]::Zero
    $cb = [FW+EnumWindowsProc]{
        param($h, $l)
        $wp = 0
        [void][FW]::GetWindowThreadProcessId($h, [ref]$wp)
        if ($pids -contains [int]$wp) {
            $len = [FW]::GetWindowTextLength($h)
            if ($len -gt 0 -and [FW]::IsWindowVisible($h)) {
                $sb = New-Object System.Text.StringBuilder ($len + 2)
                [void][FW]::GetWindowText($h, $sb, $sb.Capacity)
                if ($sb.ToString() -like '*ChatGPT*') { $script:t = $h }
            }
        }
        return $true
    }
    [void][FW]::EnumWindows($cb, [IntPtr]::Zero)
    if ($script:t -ne [IntPtr]::Zero) {
        [void][FW]::ShowWindow($script:t, 9)
        [void][FW]::SetForegroundWindow($script:t)
    }
    # 已在运行时仍尝试补注入（比如换了页面 / 上次注入被清掉）
    if (Test-Port $cdpPort) {
        $nd = Get-Node
        if ($nd) {
            Start-Process -FilePath $nd -ArgumentList @('jethub_daemon.js', '--port', "$cdpPort", '--wait', '10') -WorkingDirectory $codeDir -WindowStyle Hidden
            Write-Log "已触发 Jethub 面板补注入"
        }
    } else {
        Write-Log "提示：本次应用启动未带调试端口，重开一次可自动注入面板"
    }
    exit 0
}

# ---------- 4. 启动应用（带 CDP 调试端口，供注入面板用） ----------
$exe = $null
$cand = @(
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\chatgpt-desktop.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\ChatGPT\ChatGPT.exe'),
    (Join-Path $env:ProgramFiles 'ChatGPT\ChatGPT.exe')
)
foreach ($c in $cand) { if (Test-Path $c) { $exe = $c; break } }
if (-not $exe) {
    $g = Get-Command chatgpt-desktop.exe -ErrorAction SilentlyContinue
    if ($g) { $exe = $g.Source }
}
if (-not (Test-Path $exe)) { Write-Log "错误：找不到 $exe"; exit 1 }
Start-Process -FilePath $exe -ArgumentList "--proxy-server=http://127.0.0.1:$proxyPort", "--remote-debugging-port=$cdpPort"
Write-Log "已启动应用，参数 --proxy-server=http://127.0.0.1:$proxyPort --remote-debugging-port=$cdpPort"

# ---------- 5. 等页面出来后注入 Jethub 面板 ----------
$nd = Get-Node
if (-not $nd) { Write-Log "警告：找不到 node.exe，跳过面板注入"; exit 0 }
Start-Process -FilePath $nd -ArgumentList @('jethub_daemon.js', '--port', "$cdpPort", '--wait', '60') -WorkingDirectory $codeDir -WindowStyle Hidden
Write-Log "已后台启动 Jethub 面板注入"
