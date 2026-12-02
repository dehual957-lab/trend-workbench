<#
.SYNOPSIS
    一键运行 Freqtrade 回测 / Lookahead 审计 / Recursive 审计。
#>
param(
    [string]$Strategy = "ChanM2TripleStrategy",
    [string]$Config = "user_data\config_binance_futures_base.json",
    [string]$Timerange = "20231204-20261130",
    [string]$Timeframe = "1h",
    [string]$DetailTimeframe = "",
    [switch]$Lookahead,
    [switch]$Recursive,
    [double]$Fee = 0.0012,
    [string]$ExtraArgs = ""
)

$ErrorActionPreference = "Stop"
$LabRoot = Split-Path -Parent $PSScriptRoot
$envJson = Join-Path $LabRoot "user_data\runtime_env.json"
if (Test-Path $envJson) {
    $ftExe = (Get-Content $envJson -Raw | ConvertFrom-Json).freqtradeExe
} else {
    $ftExe = "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\freqtrade.exe"
}

$cfgPath = if ([System.IO.Path]::IsPathRooted($Config)) { $Config } else { Join-Path $LabRoot $Config }
$userData = Join-Path $LabRoot "user_data"
$stratPath = Join-Path $LabRoot "user_data\strategies"

if ($Lookahead) {
    $cmdArgs = @("lookahead-analysis", "--config", $cfgPath, "--userdir", $userData, "--strategy-path", $stratPath, "--strategy", $Strategy, "--timerange", $Timerange, "--timeframe", $Timeframe)
} elseif ($Recursive) {
    $cmdArgs = @("recursive-analysis", "--config", $cfgPath, "--userdir", $userData, "--strategy-path", $stratPath, "--strategy", $Strategy, "--timerange", $Timerange, "--timeframe", $Timeframe)
} else {
    $cmdArgs = @("backtesting", "--config", $cfgPath, "--userdir", $userData, "--strategy-path", $stratPath, "--strategy", $Strategy, "--timerange", $Timerange, "--timeframe", $Timeframe, "--fee", "$Fee", "--enable-protections", "--export", "trades", "--cache", "none")
    if ($DetailTimeframe) { $cmdArgs += @("--timeframe-detail", $DetailTimeframe) }
}

if ($ExtraArgs) {
    $cmdArgs += ($ExtraArgs -split '\s+')
}

Write-Host "[run-backtest] $ftExe $($cmdArgs -join ' ')" -ForegroundColor Cyan
& $ftExe @cmdArgs
