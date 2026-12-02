<#
.SYNOPSIS
    Freqtrade 研究与回测实验室一键环境检测/部署脚本（支持 Binance USD-M Futures 与 Hyperliquid 永续 Dry-Run / Backtest）。
#>
param(
    [switch]$CreateLocalVenv,
    [string]$ExternalVenv = "F:\codex_project\Freqtrade\freqtrade\.venv"
)

$ErrorActionPreference = "Stop"
$LabRoot = Split-Path -Parent $PSScriptRoot
$LocalVenv = Join-Path $LabRoot ".venv"

function Resolve-FreqtradeExe {
    $localExe = Join-Path $LocalVenv "Scripts\freqtrade.exe"
    if (Test-Path $localExe) { return $localExe }
    $extExe = Join-Path $ExternalVenv "Scripts\freqtrade.exe"
    if (-not $CreateLocalVenv -and (Test-Path $extExe)) { return $extExe }
    return $null
}

$ftExe = Resolve-FreqtradeExe

if (-not $ftExe) {
    Write-Host "[setup-freqtrade] 未检测到现成 Freqtrade 环境，正在 $LocalVenv 创建独立 Python 3.12 虚拟环境..." -ForegroundColor Cyan
    if (Get-Command uv -ErrorAction SilentlyContinue) {
        & uv venv $LocalVenv --python 3.12
        & uv pip install --python (Join-Path $LocalVenv "Scripts\python.exe") freqtrade ccxt pyarrow scipy scikit-learn
    } else {
        & python -m venv $LocalVenv
        & (Join-Path $LocalVenv "Scripts\pip.exe") install --upgrade pip
        & (Join-Path $LocalVenv "Scripts\pip.exe") install freqtrade ccxt pyarrow scipy scikit-learn
    }
    $ftExe = Join-Path $LocalVenv "Scripts\freqtrade.exe"
}

Write-Host "[setup-freqtrade] Freqtrade 可执行文件: $ftExe" -ForegroundColor Green
& $ftExe --version

$pyExe = Join-Path (Split-Path -Parent $ftExe) "python.exe"
& $pyExe -c "
import freqtrade, ccxt, pandas, numpy, pyarrow
print('Python libs OK | freqtrade:', freqtrade.__version__, '| ccxt:', ccxt.__version__, '| hyperliquid:', 'hyperliquid' in ccxt.exchanges)
"

# 创建标准目录结构
$dirs = @(
    "user_data\data\binance\futures",
    "user_data\data\binance\aux_metrics",
    "user_data\data\hyperliquid\futures",
    "user_data\backtest_results",
    "user_data\logs",
    "user_data\strategies\chan_lab",
    "user_data\experiments"
)
foreach ($d in $dirs) {
    $full = Join-Path $LabRoot $d
    if (-not (Test-Path $full)) { New-Item -ItemType Directory -Path $full -Force | Out-Null }
}

# 写出本地环境指针（方便所有脚本自动发现）
$envMeta = @{
    freqtradeExe = $ftExe
    pythonExe = $pyExe
    labRoot = $LabRoot
    updatedAt = (Get-Date).ToString("o")
} | ConvertTo-Json
Set-Content -Path (Join-Path $LabRoot "user_data\runtime_env.json") -Value $envMeta -Encoding UTF8

Write-Host "[setup-freqtrade] 部署与健康校验完成！支持 Binance Futures 与 Hyperliquid Dry-Run / 回测。" -ForegroundColor Green
