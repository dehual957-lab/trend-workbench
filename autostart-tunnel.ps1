<#
.SYNOPSIS
    趋势判断工作台 —— VPS 看板 SSH 隧道守护（登录自启动）。

.DESCRIPTION
    保持 `ssh -L 43131:127.0.0.1:43131 -N ubuntu@165.154.241.112` 常驻：

    1. 端口已被占用（已有隧道）时不重复建连，等待即可；
    2. SSH 进程退出后 5 秒重连；
    3. 连接存活期间每 60 秒请求一次 http://127.0.0.1:43131/health，
       连续 3 次失败就主动断开重建（处理半开连接）；
    4. 日志追加写入 outputs\shared\logs\tunnel.log（超过 2 MB 自动截断）。

    本机浏览器访问：http://127.0.0.1:43131
    远程看板只监听 127.0.0.1:43131，因此隧道下 Host 仍然合法，不需要放宽任何校验。

.PARAMETER LocalPort
    本地端口，默认 43131（避开桌面看板 43127 与引擎 API 43128）。

.PARAMETER Remote
    SSH 目标，默认 ubuntu@165.154.241.112。

.PARAMETER RestartDelaySeconds
    断开后重连等待秒数，默认 5。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\autostart-tunnel.ps1
#>
[CmdletBinding()]
param(
    [int]$LocalPort = 43131,
    [string]$Remote = 'ubuntu@165.154.241.112',
    [int]$RestartDelaySeconds = 5
)

$ErrorActionPreference = 'Continue'

$repo = $PSScriptRoot
$logDir = Join-Path $repo 'outputs\shared\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'tunnel.log'

function Write-Log([string]$message) {
    try {
        if ((Test-Path $log) -and (Get-Item $log).Length -gt 2MB) {
            Move-Item -Force $log "$log.1"
        }
        "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $message" | Add-Content -Path $log -Encoding UTF8
    } catch {
        # 日志失败不影响隧道
    }
}

function Test-TunnelPort {
    try {
        $listener = Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction Stop
        return [bool]$listener
    } catch {
        return $false
    }
}

# 端口被占用时必须确认是不是「我们的看板隧道」，否则别的服务占着也会被误判成已就绪。
function Test-WorkbenchTunnel {
    if (-not (Test-TunnelPort)) { return $false }
    try {
        $body = Invoke-RestMethod -TimeoutSec 5 "http://127.0.0.1:$LocalPort/health"
        return ($body.app -eq 'trend-workbench')
    } catch {
        return $false
    }
}

$sshArgs = @(
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'TCPKeepAlive=yes',
    '-o', 'ConnectTimeout=10',
    '-L', "${LocalPort}:127.0.0.1:${LocalPort}",
    $Remote
)

Write-Log "tunnel guard started: local=127.0.0.1:$LocalPort remote=$Remote"

while ($true) {
    try {
        if (Test-TunnelPort) {
            if (Test-WorkbenchTunnel) {
                Write-Log "port $LocalPort already serving trend-workbench; waiting"
            } else {
                Write-Log "PORT CONFLICT: 127.0.0.1:$LocalPort is owned by another service; waiting 30s"
            }
            Start-Sleep -Seconds 30
            continue
        }

        Write-Log "starting ssh $($sshArgs -join ' ')"
        $process = Start-Process -FilePath 'ssh' -ArgumentList $sshArgs -NoNewWindow -PassThru
        Start-Sleep -Seconds 2

        if ($process.HasExited) {
            Write-Log "ssh exited immediately (code $($process.ExitCode)); retry in $RestartDelaySeconds s"
            Start-Sleep -Seconds $RestartDelaySeconds
            continue
        }

        Write-Log "ssh connected (pid $($process.Id))"
        $failures = 0
        $lastHealth = Get-Date
        while (-not $process.HasExited) {
            # 5 秒感知断线，避免最长 60 秒的空窗
            $process.WaitForExit(5000) | Out-Null
            if ($process.HasExited) { break }
            if (((Get-Date) - $lastHealth).TotalSeconds -lt 60) { continue }
            $lastHealth = Get-Date
            try {
                $body = Invoke-RestMethod -TimeoutSec 8 "http://127.0.0.1:$LocalPort/health"
                if ($body.app -ne 'trend-workbench') { throw 'unexpected /health payload' }
                $failures = 0
            } catch {
                $failures++
                Write-Log "health check failed ($failures/3): $($_.Exception.Message)"
                if ($failures -ge 3) {
                    Write-Log 'tunnel looks half-dead; forcing reconnect'
                    try { Stop-Process -Id $process.Id -Force -ErrorAction Stop } catch { }
                    break
                }
            }
        }
    } catch {
        Write-Log "guard error: $($_.Exception.Message)"
    }

    Write-Log "ssh exited; retry in $RestartDelaySeconds s"
    Start-Sleep -Seconds $RestartDelaySeconds
}