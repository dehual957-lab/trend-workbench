<#
.SYNOPSIS
    趋势判断工作台 V2 —— 源码方式一键启动 / 停止脚本（Windows）。

.DESCRIPTION
    针对「从源码构建、用系统 Node 运行 outputs\shared」这种部署形态，把官方
    发行包 launcher.ps1 里那套流程搬过来：检查构建产物 → 准备日志目录 →
    注入行情所需代理 → 复用或拉起本机服务 → 校验 buildId → 打开 Edge 独立窗口。

    与官方打包版的区别：这里用的是系统 node.exe，因此官方 launcher.ps1 和
    停止本机服务.ps1 都认不出本进程（它们要求 runtime\node.exe）。停止本实例
    请用本脚本的 -Stop，或直接关闭工作台窗口。

.PARAMETER Port
    本机服务端口，默认取 outputs\shared\build-info.json 里的 port（43127）。

.PARAMETER Proxy
    显式指定行情代理，例如 http://127.0.0.1:7897。留空则依次尝试：
    当前 shell 的 HTTP_PROXY/HTTPS_PROXY → 探测 127.0.0.1:7897 是否在监听。

.PARAMETER NoProxy
    强制直连：不注入代理，并设置 NODE_USE_ENV_PROXY=0，忽略 shell 里已有的代理变量。

.PARAMETER NoWindow
    只启动后台服务，不打开 Edge 窗口。注意 server.mjs 的设计是「窗口即生命周期」：
    没有任何 /session 连接时，90 秒后会自动退出并在日志里写
    "No workbench windows remain"。仅供脚本化/冒烟场景，日常使用请勿加该参数。

.PARAMETER Stop
    停止本脚本启动过的源码实例（核对 pid + 可执行文件 + 命令行后才动手）。

.PARAMETER CheckOnly
    只打印解析结果（路径、端口、代理、buildId），不启动任何进程。

.EXAMPLE
    .\start-local.ps1

.EXAMPLE
    .\start-local.ps1 -Proxy http://127.0.0.1:7897

.EXAMPLE
    .\start-local.ps1 -Stop
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [string]$Proxy = '',
    [switch]$NoProxy,
    [switch]$NoWindow,
    [switch]$Stop,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$repoRoot   = [IO.Path]::GetFullPath($PSScriptRoot)
$appDir     = Join-Path $repoRoot 'outputs\shared'
$serverPath = Join-Path $appDir 'server.mjs'
$entryPath  = Join-Path $appDir 'public\index.html'
$manifest   = Join-Path $appDir 'build-info.json'
$logDir     = Join-Path $appDir 'logs'
$proxyProbe = '127.0.0.1:7897'

function Get-LocalHealth([string]$baseUrl) {
    $response = $null
    $reader = $null
    try {
        $request = [Net.HttpWebRequest]::Create($baseUrl + '/health')
        $request.Proxy = $null                       # 本地回环绝不过代理
        $request.AllowAutoRedirect = $false
        $request.Timeout = 1500
        $request.ReadWriteTimeout = 1500
        $response = $request.GetResponse()
        if ([int]$response.StatusCode -ne 200) { return $null }
        $reader = New-Object IO.StreamReader($response.GetResponseStream())
        $buffer = New-Object char[] 4096
        $length = $reader.ReadBlock($buffer, 0, $buffer.Length)
        if ($length -eq $buffer.Length) { return $null }
        return ((New-Object string($buffer, 0, $length)) | ConvertFrom-Json)
    }
    catch { return $null }
    finally {
        if ($null -ne $reader) { $reader.Dispose() }
        if ($null -ne $response) { $response.Dispose() }
    }
}

function Test-PortListening([int]$port) {
    return @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
        Where-Object { $_.Port -eq $port }).Count -gt 0
}

function Get-NodePath {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $cmd) { return $null }
    return [IO.Path]::GetFullPath($cmd.Source)
}

# 只认「跑的是本目录 server.mjs、端口对得上」的 node 进程，避免误杀。
# 注意：允许 server.mjs 以相对路径出现（早期手工启动实例即如此），
# 但只要命令行里给了绝对路径，就必须正好指向本目录的 server.mjs。
function Get-VerifiedServerProcess([int]$serverPid, [string]$nodePath, [int]$port) {
    if ($serverPid -le 0) { return $null }
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $serverPid) -ErrorAction SilentlyContinue
    if ($null -eq $process) { return $null }
    if ([string]::IsNullOrWhiteSpace($process.ExecutablePath) -or [string]::IsNullOrWhiteSpace($process.CommandLine)) { return $null }
    if (![string]::Equals([IO.Path]::GetFullPath($process.ExecutablePath), $nodePath, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    $commandLine = $process.CommandLine
    # 命令行里 server.mjs 可能以相对名或带路径出现，前面允许空格/引号/路径分隔符
    if ($commandLine -notmatch '(^|[\s"\\/])server\.mjs(\s|"|$)') { return $null }
    if ($commandLine -notmatch ('--port\s+' + $port + '([\s"]|$)')) { return $null }
    $absolute = [regex]::Match($commandLine, '"([^"]*server\.mjs)"')
    if ($absolute.Success) {
        $candidate = $absolute.Groups[1].Value.Trim()
        if ([IO.Path]::IsPathRooted($candidate) -and
            ![string]::Equals([IO.Path]::GetFullPath($candidate), $serverPath, [StringComparison]::OrdinalIgnoreCase)) {
            return $null
        }
    }
    return $process
}

function Find-Edge {
    $candidates = @()
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
    if ($env:ProgramFiles)        { $candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
    if ($env:LOCALAPPDATA)        { $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe') }
    return ($candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1)
}

function Resolve-ProxyRoute([string]$explicit, [bool]$disable) {
    if ($disable) { return @{ Mode = 'disabled'; Http = $null; Https = $null } }
    if (![string]::IsNullOrWhiteSpace($explicit)) {
        return @{ Mode = 'explicit'; Http = $explicit.Trim(); Https = $explicit.Trim() }
    }
    if (![string]::IsNullOrWhiteSpace($env:HTTP_PROXY) -or ![string]::IsNullOrWhiteSpace($env:HTTPS_PROXY)) {
        $http  = $env:HTTP_PROXY
        $https = $env:HTTPS_PROXY
        if ([string]::IsNullOrWhiteSpace($https)) { $https = $http }
        if ([string]::IsNullOrWhiteSpace($http))  { $http  = $https }
        return @{ Mode = 'inherited'; Http = $http; Https = $https }
    }
    $hostPart, $portPart = $proxyProbe.Split(':')
    if (Test-PortListening ([int]$portPart)) {
        $url = 'http://' + $proxyProbe
        return @{ Mode = 'auto-detected'; Http = $url; Https = $url }
    }
    return @{ Mode = 'direct'; Http = $null; Https = $null }
}

# ---------------- 前置检查 ----------------
foreach ($required in @($serverPath, $entryPath, $manifest)) {
    if (!(Test-Path -LiteralPath $required -PathType Leaf)) {
        throw ('构建产物缺失：' + $required + [Environment]::NewLine +
               '请先在仓库根目录执行： npm ci --prefix work/chan-market; npm run build --prefix work/chan-market')
    }
}

$nodePath = Get-NodePath
if ($null -eq $nodePath) { throw '找不到 node.exe，请先安装 Node.js 24 或把它加入 PATH。' }

$info = Get-Content -LiteralPath $manifest -Encoding UTF8 -Raw | ConvertFrom-Json
$expectedBuild = [string]$info.buildId
if ($expectedBuild -cnotmatch '^[0-9a-f]{64}$') { throw 'build-info.json 里的 buildId 无效，请重新构建。' }
if ($Port -eq 0) { $Port = [int]$info.port }
if ($Port -lt 1024 -or $Port -gt 65535) { throw ('端口不合法：' + $Port) }
$baseUrl = 'http://127.0.0.1:' + $Port

# ---------------- 停止模式 ----------------
if ($Stop) {
    $health = Get-LocalHealth $baseUrl
    if ($null -eq $health) {
        Write-Output ('本机服务未运行（' + $baseUrl + '），无需停止。')
        return
    }
    if ($health.app -ne 'trend-workbench') { throw '端口被其他程序占用，未停止任何进程。' }
    $targetPid = 0
    if (![int]::TryParse([string]$health.pid, [ref]$targetPid)) { throw '健康检查返回的 pid 无效，未停止任何进程。' }
    if ($null -eq (Get-VerifiedServerProcess $targetPid $nodePath $Port)) {
        throw '该进程不是本脚本启动的源码实例（例如是打包版的 runtime\node.exe），未停止任何进程。请改用官方 launcher / 停止本机服务.ps1，或直接关窗口。'
    }
    Stop-Process -Id $targetPid -ErrorAction Stop
    Write-Output ('已停止源码实例 PID ' + $targetPid + '（' + $baseUrl + '）。')
    return
}

$route = Resolve-ProxyRoute $Proxy ([bool]$NoProxy)
$edgePath = $null
if (!$NoWindow -and !$CheckOnly) {
    $edgePath = Find-Edge
    if (!$edgePath) { throw '没有找到 Microsoft Edge，无法打开独立窗口；可加 -NoWindow 只启动服务。' }
}

if ($CheckOnly) {
    [pscustomobject]@{
        RepoDirectory = $repoRoot
        AppDirectory  = $appDir
        Node          = $nodePath
        Server        = $serverPath
        Port          = $Port
        Url           = $baseUrl + '/'
        BuildId       = $expectedBuild
        Version       = [string]$info.version
        ProxyMode     = $route.Mode
        HttpProxy     = $route.Http
        HttpsProxy    = $route.Https
        Edge          = (Find-Edge)
    }
    return
}

Write-Output ('代理路由：' + $route.Mode + $(if ($route.Http) { ' → ' + $route.Http } else { '（直连）' }))

# ---------------- 复用或重启服务 ----------------
$health = Get-LocalHealth $baseUrl
$startedProcess = $null
if ($null -ne $health -and $health.app -eq 'trend-workbench' -and $health.buildId -ceq $expectedBuild) {
    $runningPid = [int]$health.pid
    if ($null -ne (Get-VerifiedServerProcess $runningPid $nodePath $Port)) {
        Write-Output ('复用已运行的服务：PID ' + $runningPid + '（buildId ' + $expectedBuild.Substring(0,8) + '…）')
        $reused = $true
    }
    else {
        throw ('端口 ' + $Port + ' 上的工作台身份无法核实（可能是打包版实例），未接管。请先关闭它的窗口。')
    }
}
elseif ($null -ne $health -and $health.app -eq 'trend-workbench') {
    # buildId 不一致：旧构建残留，确认身份后替换
    $oldPid = [int]$health.pid
    $oldProcess = Get-VerifiedServerProcess $oldPid $nodePath $Port
    if ($null -eq $oldProcess) { throw '端口上的旧服务不是本脚本启动的源码实例，未接管。请先手动关闭。' }
    Write-Output ('检测到旧构建实例 PID ' + $oldPid + '（buildId ' + $health.buildId.Substring(0,8) + '…），替换为新构建。')
    Stop-Process -Id $oldPid -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ((Test-PortListening $Port) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 200 }
    if (Test-PortListening $Port) { throw ('端口 ' + $Port + ' 仍被占用，无法启动新实例。') }
    $reused = $false
}
else {
    if (Test-PortListening $Port) { throw ('端口 ' + $Port + ' 已被其他程序占用，请先释放。') }
    $reused = $false
}

if (!$reused) {
    [void][IO.Directory]::CreateDirectory($logDir)
    $stdoutLog = Join-Path $logDir 'server.stdout.log'
    $stderrLog = Join-Path $logDir 'server.stderr.log'
    foreach ($log in @($stdoutLog, $stderrLog)) {
        if (Test-Path -LiteralPath $log) {
            Copy-Item -LiteralPath $log -Destination ($log -replace '\.log$', '.prev.log') -Force
        }
    }
    $savedProxy = @{}
    foreach ($name in @('HTTP_PROXY','HTTPS_PROXY','NO_PROXY','NODE_USE_ENV_PROXY','http_proxy','https_proxy','no_proxy')) {
        $savedProxy[$name] = [Environment]::GetEnvironmentVariable($name)
    }
    try {
        if ($NoProxy) {
            $env:HTTP_PROXY = $null; $env:HTTPS_PROXY = $null
            $env:http_proxy = $null; $env:https_proxy = $null
            $env:NODE_USE_ENV_PROXY = '0'
        }
        elseif ($route.Http) {
            $env:HTTP_PROXY = $route.Http;  $env:HTTPS_PROXY = $route.Https
            $env:http_proxy = $route.Http;  $env:https_proxy = $route.Https
            $env:NODE_USE_ENV_PROXY = $null
        }
        # 注意：PowerShell 变量名不区分大小写，这里不能叫 $noProxy
        # （会和开关参数 [switch]$NoProxy 撞名，导致类型转换失败）
        $bypassList = @('localhost:43127','localhost','127.0.0.1','::1')
        if (![string]::IsNullOrWhiteSpace($env:NO_PROXY)) { $bypassList += $env:NO_PROXY.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ } }
        $env:NO_PROXY = ($bypassList | Select-Object -Unique) -join ','
        $env:no_proxy = $env:NO_PROXY

        $arguments = '"{0}" --port {1}' -f $serverPath, $Port
        $startedProcess = Start-Process -FilePath $nodePath -ArgumentList $arguments `
            -WorkingDirectory $appDir -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
    }
    finally {
        foreach ($name in $savedProxy.Keys) {
            [Environment]::SetEnvironmentVariable($name, $savedProxy[$name])
        }
    }
    Write-Output ('启动服务：node server.mjs --port ' + $Port + '（PID ' + $startedProcess.Id + '）')

    $deadline = [DateTime]::UtcNow.AddSeconds(40)
    $health = $null
    do {
        Start-Sleep -Milliseconds 250
        if ($startedProcess.HasExited) {
            $tail = @()
            if (Test-Path -LiteralPath $stderrLog) { $tail = Get-Content -LiteralPath $stderrLog -Tail 15 -ErrorAction SilentlyContinue }
            throw ('本机服务启动后立即退出（退出码 ' + $startedProcess.ExitCode + '）。' + [Environment]::NewLine + ($tail -join [Environment]::NewLine))
        }
        $health = Get-LocalHealth $baseUrl
    } while (($null -eq $health -or $health.buildId -cne $expectedBuild) -and [DateTime]::UtcNow -lt $deadline)

    if ($null -eq $health -or $health.buildId -cne $expectedBuild) {
        throw ('服务 40 秒内未就绪，请查看日志：' + $logDir)
    }
}

if ($NoWindow) {
    [pscustomobject]@{
        App      = 'trend-workbench'
        Url      = $baseUrl + '/'
        ServerPid = [int]$health.pid
        BuildId  = [string]$health.buildId
        Version  = [string]$health.version
        Reused   = $reused
        Logs     = $logDir
        ProxyMode = $route.Mode
    }
    return
}

Start-Process -FilePath $edgePath -ArgumentList ('--app="' + $baseUrl + '/"')
Write-Output ('已打开独立窗口：' + $baseUrl + '/   （关闭窗口后服务会自动退出）')
