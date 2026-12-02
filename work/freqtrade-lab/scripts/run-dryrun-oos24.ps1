<#
.SYNOPSIS
    一键启动 Binance USD-M Futures 全量 24 币 OOS24 纯 4h (C1+P1, UNIFORM_M2) Dry-Run 影子盘（严禁真实下单）。
.DESCRIPTION
    基于禁缓存全量 24 币 3 年实证 (+115.39%, DD 17.92%, SR 1.105, lookahead has_bias=False) 与 8 币子集反证 (-22.05%)，
    OOS_4H 影子盘必须扫描全量 24 币宇宙以捕获肥尾趋势广度，同时全程强制 FT_USE_FEATURE_CACHE=0 实时逐根重算。
#>
param(
    [string]$Strategy = "Adaptive3DRouterStrategy",
    [string]$Config = "user_data\config_binance_oos24_dryrun.json",
    [int]$TimeoutSec = 0
)

$ErrorActionPreference = "Stop"
$LabRoot = Split-Path -Parent $PSScriptRoot
$envJson = Join-Path $LabRoot "user_data\runtime_env.json"
$ftExe = if (Test-Path $envJson) { (Get-Content $envJson -Raw | ConvertFrom-Json).freqtradeExe } else { "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\freqtrade.exe" }
$cfgPath = if ([System.IO.Path]::IsPathRooted($Config)) { $Config } else { Join-Path $LabRoot $Config }

# 安全红线硬校验：必须 dry_run = true 且严禁携带非空 Binance API secret
$cfgObj = Get-Content $cfgPath -Raw | ConvertFrom-Json
if ($cfgObj.dry_run -ne $true) {
    throw "安全拦截：Dry-Run 脚本禁止使用 dry_run!=true 的配置文件 ($cfgPath)！"
}
if ($cfgObj.exchange.secret -and $cfgObj.exchange.secret.Trim().Length -gt 0) {
    throw "安全拦截：Dry-Run 配置禁止携带非空 Binance API secret！"
}

# OOS24 纯 4h 影子盘核心策略参数（与 OOS24_CACHE_OFF_5S 实证完全对齐）
$env:FT_USE_FEATURE_CACHE = "0"
$env:FT_ROUTER_MODE = "UNIFORM_M2"
$env:FT_SUB_STRATS = "C1,P1"
$env:FT_RISK_PCT = "0.005"
$env:FT_EQUITY_CAP_USD = "600.0"
$env:FT_MAX_SAME_DIR = "3"
$env:FT_LEVERAGE = "1.0"
$env:FT_MAX_SLOT_NOTIONAL_PCT = "0.20"
$env:FT_CENTER_RATCHET = "1"

$userData = Join-Path $LabRoot "user_data"
$stratPath = Join-Path $LabRoot "user_data\strategies"
$dbUrl = "sqlite:///" + ((Join-Path $userData "tradesv3.binance.oos24.dryrun.sqlite") -replace '\\', '/')
$logFile = Join-Path $userData "logs\binance-oos24-dryrun.log"

$cmdArgs = @(
    "trade",
    "--config", $cfgPath,
    "--userdir", $userData,
    "--strategy-path", $stratPath,
    "--strategy", $Strategy,
    "--db-url", $dbUrl,
    "--logfile", $logFile
)

Write-Host "[oos24-dryrun] 启动 Binance OOS24 全量24币 纯4h (UNIFORM_M2, C1+P1, CACHE=0) 实时模拟盘（不下单）：$Strategy" -ForegroundColor Green
if ($TimeoutSec -gt 0) {
    $proc = Start-Process -FilePath $ftExe -ArgumentList $cmdArgs -NoNewWindow -PassThru
    Start-Sleep -Seconds $TimeoutSec
    if (-not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force
        Write-Host "[oos24-dryrun] 已按 Smoke 超时 ($TimeoutSec s) 正常停止，日志见 $logFile" -ForegroundColor Yellow
    }
} else {
    & $ftExe @cmdArgs
}
