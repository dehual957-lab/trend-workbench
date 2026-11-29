<#
.SYNOPSIS
    趋势判断工作台 —— 登录自启动入口（供 Windows 计划任务调用）。

.DESCRIPTION
    电脑重启 / 重新登录后，让 http://127.0.0.1:43127 自动可用：

    1. 先等本机代理端口就绪（例如 Clash 的 7890），避免开机瞬间行情源被限流；
    2. 若工作台已经在运行（/health 报告有活跃窗口），则不重复开窗；
    3. 调用仓库根目录 start-local.ps1：拉起 node server.mjs、等 /health 的 buildId
       与本地构建一致、打开 Edge 独立窗口；
    4. 全过程追加写入 outputs\shared\logs\autostart.log，失败时退出码 1。

    注意：工作台是「窗口即生命周期」的桌面形态，窗口全部关闭后服务会在 5 秒后退出。
    本脚本只负责登录后自动拉起一次；关窗后想再用，跑一次 start-local.ps1 即可。

.PARAMETER WarmupSeconds
    登录后先等多久再动手，默认 10 秒，给网络/桌面留出初始化时间。

.PARAMETER ProxyWaitSeconds
    等系统代理端口就绪的最长秒数，默认 90；超时不阻塞启动，只在日志里记一笔。

.PARAMETER ShowErrors
    失败时弹一个消息框（手工排查时可加；登录自启动时不要加，避免开机弹窗）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\autostart-workbench.ps1

.EXAMPLE
    .\autostart-workbench.ps1 -WarmupSeconds 0 -ShowErrors
#>
[CmdletBinding()]
param(
    [int]$WarmupSeconds = 10,
    [int]$ProxyWaitSeconds = 90,
    [switch]$ShowErrors
)

$ErrorActionPreference = 'Stop'

$repoRoot    = [IO.Path]::GetFullPath($PSScriptRoot)
$appDir      = Join-Path $repoRoot 'outputs\shared'
$startScript = Join-Path $repoRoot 'start-local.ps1'
$manifest    = Join-Path $appDir 'build-info.json'
$logDir      = Join-Path $appDir 'logs'
$logPath     = Join-Path $logDir 'autostart.log'
$maxLogBytes = 512KB

function Write-AutoLog([string]$message) {
    try {
        [void][IO.Directory]::CreateDirectory($logDir)
        if ((Test-Path -LiteralPath $logPath) -and ((Get-Item -LiteralPath $logPath).Length -gt $maxLogBytes)) {
            Move-Item -LiteralPath $logPath -Destination (Join-Path $logDir 'autostart.prev.log') -Force
        }
        $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $message + [Environment]::NewLine
        [IO.File]::AppendAllText($logPath, $line, [Text.UTF8Encoding]::new($true))
    }
    catch { }
}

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
        if ($length -le 0) { return $null }
        return ((New-Object string($buffer, 0, $length)) | ConvertFrom-Json)
    }
    catch { return $null }
    finally {
        if ($null -ne $reader) { $reader.Dispose() }
        if ($null -ne $response) { $response.Dispose() }
    }
}

function Test-TcpPort([string]$targetHost, [int]$targetPort, [int]$timeoutMs = 800) {
    $client = $null
    try {
        $client = New-Object Net.Sockets.TcpClient
        $task = $client.ConnectAsync($targetHost, $targetPort)
        if (!$task.Wait($timeoutMs)) { return $false }
        return $client.Connected
    }
    catch { return $false }
    finally { if ($null -ne $client) { $client.Dispose() } }
}

# 只读系统代理设置，取出「主机:端口」，用于等待代理就绪（不改任何设置）。
function Get-SystemProxyTarget {
    try {
        $settings = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
        if ([int]$settings.ProxyEnable -ne 1) { return $null }
        $server = [string]$settings.ProxyServer
        if ([string]::IsNullOrWhiteSpace($server)) { return $null }
        if ($server -match '=') {
            $mapped = @($server.Split(';') | Where-Object { $_ -match '^\s*https?\s*=' })
            if ($mapped.Count -eq 0) { return $null }
            $server = ($mapped[0] -split '=', 2)[1]
        }
        $server = $server.Trim() -replace '^[a-zA-Z][a-zA-Z0-9+.-]*://', ''
        $match = [regex]::Match($server, '^(?<host>[^:\s]+):(?<port>\d{1,5})$')
        if (!$match.Success) { return $null }
        return [pscustomobject]@{
            Host = $match.Groups['host'].Value
            Port = [int]$match.Groups['port'].Value
        }
    }
    catch { return $null }
}

function Wait-ProxyReady([int]$timeoutSeconds) {
    $target = Get-SystemProxyTarget
    if ($null -eq $target) {
        Write-AutoLog '代理：系统代理未启用或无法解析，按直连处理。'
        return
    }
    $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(0, $timeoutSeconds))
    while ($true) {
        if (Test-TcpPort $target.Host $target.Port) {
            Write-AutoLog ('代理：' + $target.Host + ':' + $target.Port + ' 已就绪。')
            return
        }
        if ([DateTime]::UtcNow -ge $deadline) {
            Write-AutoLog ('代理：' + $target.Host + ':' + $target.Port + ' 在 ' + $timeoutSeconds + ' 秒内未监听，继续按当前网络启动。')
            return
        }
        Start-Sleep -Milliseconds 1000
    }
}

function Test-WorkbenchWindow([int]$port) {
    $marker = '127.0.0.1:' + $port
    $windows = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $marker + '*') })
    return $windows.Count -gt 0
}

$exitCode = 1
try {
    Write-AutoLog ('==== 登录自启动开始（PID ' + $PID + '，PowerShell ' + $PSVersionTable.PSVersion.ToString() + '）====')

    foreach ($required in @($startScript, $manifest)) {
        if (!(Test-Path -LiteralPath $required -PathType Leaf)) {
            throw ('缺少文件：' + $required)
        }
    }

    $info = Get-Content -LiteralPath $manifest -Encoding UTF8 -Raw | ConvertFrom-Json
    $port = [int]$info.port
    $buildId = [string]$info.buildId
    $baseUrl = 'http://127.0.0.1:' + $port
    Write-AutoLog ('目标：' + $baseUrl + '/  构建 ' + $buildId.Substring(0, 8) + '…')

    if ($WarmupSeconds -gt 0) {
        Write-AutoLog ('预热：等 ' + $WarmupSeconds + ' 秒让桌面与网络就绪。')
        Start-Sleep -Seconds $WarmupSeconds
    }

    # 已经在运行且已有窗口：不重复开第二个窗口。
    $health = Get-LocalHealth $baseUrl
    if ($null -ne $health -and $health.app -eq 'trend-workbench' -and [int]$health.activeWindows -ge 1) {
        Write-AutoLog ('已在运行（PID ' + $health.pid + '，活跃窗口 ' + $health.activeWindows + '），本次不重复打开窗口。')
        $exitCode = 0
        return
    }

    Wait-ProxyReady $ProxyWaitSeconds

    # start-local.ps1 自带「复用 / 重启 / 建 logs 目录 / 等就绪 / 开窗」的全部逻辑。
    $attempt = 0
    $output = $null
    while ($attempt -lt 2) {
        $attempt++
        try {
            $output = (& $startScript *>&1 | Out-String)
            if (![string]::IsNullOrWhiteSpace($output)) {
                foreach ($line in ($output -split "`r?`n")) {
                    if (![string]::IsNullOrWhiteSpace($line)) { Write-AutoLog ('  | ' + $line.Trim()) }
                }
            }
            break
        }
        catch {
            Write-AutoLog ('第 ' + $attempt + ' 次启动失败：' + $_.Exception.Message)
            if ($attempt -ge 2) { throw }
            Write-AutoLog '10 秒后重试一次。'
            Start-Sleep -Seconds 10
        }
    }

    # 核对结果：服务健康 + 真的有一个指向本端口的 Edge 独立窗口。
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    $ready = $false
    $windowed = $false
    while ([DateTime]::UtcNow -lt $deadline) {
        $health = Get-LocalHealth $baseUrl
        if ($null -ne $health -and $health.app -eq 'trend-workbench' -and [int]$health.activeWindows -ge 1) {
            $ready = $true
            break
        }
        Start-Sleep -Milliseconds 500
    }
    $windowed = Test-WorkbenchWindow $port

    if (!$ready) {
        throw ('服务未在预期时间内带着活跃窗口就绪（' + $baseUrl + '/health）。请查看 outputs\shared\logs\server.stderr.log。')
    }

    Write-AutoLog ('启动完成：服务 PID ' + $health.pid + '，活跃窗口 ' + $health.activeWindows + '，Edge 独立窗口 ' + $(if ($windowed) { '已检测到' } else { '未在进程命令行中发现（可能被 Edge 复用）' }) + '。')
    $exitCode = 0
}
catch {
    $message = $_.Exception.Message
    Write-AutoLog ('ERROR ' + $message)
    if ($ShowErrors) {
        try {
            Add-Type -AssemblyName System.Windows.Forms
            [void][Windows.Forms.MessageBox]::Show(($message + [Environment]::NewLine + [Environment]::NewLine + '日志：' + $logPath), '趋势判断工作台自启动失败', [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Error)
        }
        catch { }
    }
    $exitCode = 1
}
finally {
    Write-AutoLog ('==== 登录自启动结束（退出码 ' + $exitCode + '）====')
}

exit $exitCode
