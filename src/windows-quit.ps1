# Executed by the detached helper with $desktopId set to the claimed DSH PID.
# Use the caption menu, since WM_CLOSE only hides the window on Windows.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$process = Get-Process -Id $desktopId
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$children = [System.Windows.Automation.TreeScope]::Children
$menuBar = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::MenuBar)
$menuItem = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::MenuItem)

# The host can load the plugin before the renderer mounts the caption.
$timer = [Diagnostics.Stopwatch]::StartNew()
$applicationNames = @('Application','应用','アプリケーション','Solicitud','Anwendung','Приложение','Aplicativo')
$exitNames = @('Exit','退出','終了','Salir','Quitter','Beenden','Выход','Sair')
:waitForCaption do {
    Start-Sleep -Milliseconds 300
    $process.Refresh()
    if ($process.HasExited) { return }
    if ($process.MainWindowHandle -eq [IntPtr]::Zero) { continue }
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    if ($window.Current.ProcessId -ne $desktopId) { return }
    foreach ($bar in $window.FindAll($descendants, $menuBar)) {
        $app = $bar.FindFirst($children, $menuItem)
        if ($app -and $app.Current.ProcessId -eq $desktopId -and $app.Current.Name -in $applicationNames) {
            break waitForCaption
        }
    }
    $app = $null
} while ($timer.ElapsedMilliseconds -lt 15000)
if (!$app) { return }

$expand = $app.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
if ($expand.Current.ExpandCollapseState -eq 'Collapsed') { $expand.Expand() }

# Only invoke a native Electron menu item, never a page control.
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 100
    foreach ($item in $window.FindAll($descendants, $menuItem)) {
        if ($item.Current.ProcessId -eq $desktopId -and
            $item.Current.ClassName -eq 'MenuItemView' -and
            $item.Current.Name -in $exitNames) {
            $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            return
        }
    }
}
