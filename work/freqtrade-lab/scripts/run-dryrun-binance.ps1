<#
.SYNOPSIS
    一键启动 Binance USD-M Futures 永续合约 Dry-Run（实时行情模拟盘，严禁真实下单）。
#>
param(
    [string]$Strategy = "ChanM2TripleStrategy",
    [string]$Config = "user_data\config_binance_dryrun.json",
    [int]$TimeoutSec = 0
)

$ErrorActionPreference = "Stop"
$LabRoot = Split-Path -Parent $PSScriptRoot
$envJson = Join-Path $LabRoot "user_data\runtime_env.json"
$ftExe = if (Test-Path $envJson) { (Get-Content $envJson -Raw | ConvertFrom-Json).freqtradeExe } else { "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\freqtrade.exe" }
$cfgPath = if ([System.IO.Path]::IsPathRooted($Config)) { $Config } else { Join-Path $LabRoot $Config }

$cfgObj = Get-Content $cfgPath -Raw | ConvertFrom-Json
if ($cfgObj.dry_run -ne $true) {
    throw "安全拦截：Dry-Run 脚本禁止使用 dry_run!=true 的配置文件 ($cfgPath)！"
}
if ($cfgObj.exchange.secret -and $cfgObj.exchange.secret.Trim().Length -gt 0) {
    throw "安全拦截：Dry-Run 配置禁止携带非空 Binance API secret！"
}

$userData = Join-Path $LabRoot "user_data"
$stratPath = Join-Path $LabRoot "user_data\strategies"
$dbUrl = "sqlite:///" + ((Join-Path $userData "tradesv3.binance.dryrun.sqlite") -replace '\\', '/')
$logFile = Join-Path $userData "logs\binance-dryrun.log"

$cmdArgs = @(
    "trade",
    "--config", $cfgPath,
    "--userdir", $userData,
    "--strategy-path", $stratPath,
    "--strategy", $Strategy,
    "--db-url", $dbUrl,
    "--logfile", $logFile
)

Write-Host "[binance-dryrun] 启动 Binance Futures 实时模拟盘（不下单）：$Strategy" -ForegroundColor Green
if ($TimeoutSec -gt 0) {
    $proc = Start-Process -FilePath $ftExe -ArgumentList $cmdArgs -NoNewWindow -PassThru
    Start-Sleep -Seconds $TimeoutSec
    if (-not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force
        Write-Host "[binance-dryrun] 已按 Smoke 超时 ($TimeoutSec s) 正常停止，日志见 $logFile" -ForegroundColor Yellow
    }
} else {
    & $ftExe @cmdArgs
}
