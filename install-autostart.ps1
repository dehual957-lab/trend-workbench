<#
.SYNOPSIS
    注册 / 卸载「趋势判断工作台 登录自启动」计划任务（Windows）。

.DESCRIPTION
    电脑重启或重新登录后，自动把工作台拉起来：
    node server.mjs（127.0.0.1:43127）+ Edge 独立窗口，使
    http://127.0.0.1:43127 随时可用。

    本脚本只负责「登记计划任务」，具体启动动作由仓库根目录的
    autostart-workbench.ps1 完成（先等代理就绪，再调用 start-local.ps1，
    并把过程写进 outputs\shared\logs\autostart.log）。

    任务特性：
    - 触发器：当前用户登录时（InteractiveToken，需要桌面才能开窗口），延迟 30 秒；
    - 动作：powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden
            -File autostart-workbench.ps1（运行时不弹控制台窗口）；
    - 已在运行（/health 有活跃窗口）时不会开第二个窗口；
    - 失败自动重试 2 次（间隔 1 分钟），执行时长不限。

.PARAMETER TaskName
    计划任务名称，默认「趋势判断工作台 登录自启动」。

.PARAMETER DelaySeconds
    登录后延迟多少秒再启动，默认 30，给网络 / 代理留初始化时间。

.PARAMETER Remove
    删除该计划任务（不删除脚本，也不改动工作台本身）。

.PARAMETER CheckOnly
    只打印将要登记的内容，不真正写入。

.EXAMPLE
    .\install-autostart.ps1

.EXAMPLE
    .\install-autostart.ps1 -CheckOnly

.EXAMPLE
    .\install-autostart.ps1 -Remove
#>
[CmdletBinding()]
param(
    [string]$TaskName = '趋势判断工作台 登录自启动',
    [int]$DelaySeconds = 30,
    [switch]$Remove,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

$repoRoot       = [IO.Path]::GetFullPath($PSScriptRoot)
$autostartScript = Join-Path $repoRoot 'autostart-workbench.ps1'
$entryScript     = Join-Path $repoRoot 'start-local.ps1'
$userId          = [string]("$env:USERDOMAIN\$env:USERNAME")
$powershellExe   = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Connect-TaskScheduler {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    return $service
}

function Get-TaskFolder($service) {
    return $service.GetFolder('\')
}

if (!(Test-Path -LiteralPath $powershellExe -PathType Leaf)) { throw ('找不到 Windows PowerShell：' + $powershellExe) }

if ($Remove) {
    $service = Connect-TaskScheduler
    $folder = Get-TaskFolder $service
    try {
        $existing = $folder.GetTask($TaskName)
    }
    catch {
        $existing = $null
    }
    if ($null -eq $existing) {
        Write-Output ('计划任务「' + $TaskName + '」不存在，无需删除。')
        return
    }
    $folder.DeleteTask($TaskName, 0)
    Write-Output ('已删除计划任务「' + $TaskName + '」。工作台如需启动，直接跑 .\start-local.ps1。')
    return
}

foreach ($required in @($autostartScript, $entryScript)) {
    if (!(Test-Path -LiteralPath $required -PathType Leaf)) { throw ('缺少文件：' + $required) }
}

$arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $autostartScript + '"'
$description = ('电脑登录后自动拉起趋势判断工作台（node server.mjs --port 43127 + Edge 独立窗口），使 http://127.0.0.1:43127 可用。' +
                '入口脚本 autostart-workbench.ps1，日志 outputs\shared\logs\autostart.log。')

if ($CheckOnly) {
    [pscustomobject]@{
        TaskName        = $TaskName
        RunAsUser       = $userId
        Trigger         = 'AtLogOn（InteractiveToken），延迟 ' + $DelaySeconds + ' 秒'
        Command         = $powershellExe
        Arguments       = $arguments
        WorkingDirectory = $repoRoot
        AutostartScript = $autostartScript
        LogFile         = (Join-Path $repoRoot 'outputs\shared\logs\autostart.log')
    }
    return
}

$service = Connect-TaskScheduler
$folder = Get-TaskFolder $service

$definition = $service.NewTask(0)
$definition.RegistrationInfo.Description = $description
try { $definition.RegistrationInfo.Author = $userId } catch { }

$settings = $definition.Settings
$settings.Enabled = $true
$settings.AllowDemandStart = $true
$settings.DisallowStartIfOnBatteries = $false
$settings.StopIfGoingOnBatteries = $false
$settings.StartWhenAvailable = $true
$settings.RunOnlyIfIdle = $false
$settings.WakeToRun = $false
$settings.ExecutionTimeLimit = 'PT0S'          # 不限时长
$settings.MultipleInstances = 2                # IgnoreNew
$settings.RestartCount = 2
$settings.RestartInterval = 'PT1M'
try { $settings.Priority = 7 } catch { }

$trigger = $definition.Triggers.Create(9)      # 9 = TASK_TRIGGER_LOGON
$trigger.UserId = $userId
$trigger.Enabled = $true
if ($DelaySeconds -gt 0) { $trigger.Delay = 'PT' + $DelaySeconds + 'S' }

$action = $definition.Actions.Create(0)        # 0 = TASK_ACTION_EXEC
$action.Path = $powershellExe
$action.Arguments = $arguments
$action.WorkingDirectory = $repoRoot

$principal = $definition.Principal
$principal.UserId = $userId
$principal.LogonType = 3                        # InteractiveToken：需要交互桌面才能开 Edge 窗口
$principal.RunLevel = 0                         # LeastPrivilege

# 6 = TASK_CREATE_OR_UPDATE（重复执行即覆盖）
[void]$folder.RegisterTaskDefinition($TaskName, $definition, 6, $null, $null, 3)

$task = $folder.GetTask($TaskName)
$nextRun = '登录时'
try { if ($task.NextRunTime) { $nextRun = ([datetime]$task.NextRunTime).ToString('yyyy-MM-dd HH:mm:ss') } } catch { }

[pscustomobject]@{
    TaskName   = $TaskName
    State      = switch ([int]$task.State) { 0 { 'Unknown' } 1 { 'Disabled' } 2 { 'Queued' } 3 { 'Ready' } 4 { 'Running' } default { [string]$task.State } }
    RunAsUser  = $userId
    Trigger    = 'AtLogOn，延迟 ' + $DelaySeconds + ' 秒'
    NextRun    = $nextRun
    Script     = $autostartScript
    LogFile    = (Join-Path $repoRoot 'outputs\shared\logs\autostart.log')
    Hint       = '立即验证：.\install-autostart.ps1 -CheckOnly 看配置；手动跑 .\start-local.ps1 看启动；卸载：.\install-autostart.ps1 -Remove'
}
