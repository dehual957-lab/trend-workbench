<#
.SYNOPSIS
    注册「VPS 看板 SSH 隧道」登录自启动任务。

.DESCRIPTION
    创建计划任务 TrendWorkbenchTunnel：用户登录后以隐藏窗口运行
    autostart-tunnel.ps1，并由脚本自身负责断线重连与健康检查。

    - 任务不设执行时长上限（常驻）；
    - 只在登录时触发；注销/重启后登录会重新拉起；
    - 重复运行本脚本会覆盖同名任务（-Force）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\install-tunnel-task.ps1
#>
[CmdletBinding()]
param([string]$TaskName = 'TrendWorkbenchTunnel')

$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'autostart-tunnel.ps1'
if (-not (Test-Path $script)) { throw "缺少 $script" }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Description '趋势判断工作台：VPS 看板 SSH 隧道守护（127.0.0.1:43131）' -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTask -TaskName $TaskName
"registered: $($info.TaskName) state=$($info.State)"
"action: $($action.Execute) $($action.Arguments)"