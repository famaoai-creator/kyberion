import { safeExecResultAsync } from '../secure-io.js';
import { powerShellStdinArgs, windowsPowerShellEnv } from './windows-powershell.js';

export async function runWindowsDesktopScript(
  script: string,
  env: Record<string, string> = {},
  options: { timeoutMs?: number; maxOutputMB?: number; executable?: string } = {}
): Promise<string> {
  const result = await safeExecResultAsync(
    options.executable ?? 'powershell.exe',
    powerShellStdinArgs(),
    {
      env: { ...windowsPowerShellEnv(), ...env, SYSTEM_ROLE: undefined },
      input: '[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)\n' + script,
      timeoutMs: options.timeoutMs ?? 20_000,
      maxOutputMB: options.maxOutputMB ?? 1,
      forceKillOnAbort: true,
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Windows desktop operation failed (exit ${result.status})`);
  }
  return result.stdout;
}

export const WINDOWS_CAPTURE_SCRIPT = `Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class KyberionCapture {
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
  private delegate bool EnumWindowsCallback(IntPtr window, IntPtr context);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr context);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
  [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

  public sealed class WindowTarget {
    public IntPtr Handle;
    public int ProcessId;
    public string Title;
  }

  private static WindowTarget ReadWindow(IntPtr window, string application) {
    if (!IsWindowVisible(window) || IsIconic(window)) return null;
    int cloaked;
    if (DwmGetWindowAttribute(window, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return null;
    int pid;
    if (GetWindowThreadProcessId(window, out pid) == 0) return null;
    try {
      using (var process = Process.GetProcessById(pid)) {
        if (!String.Equals(process.ProcessName, application, StringComparison.OrdinalIgnoreCase)) return null;
      }
    } catch (ArgumentException) { return null; }
      catch (InvalidOperationException) { return null; }
      catch (System.ComponentModel.Win32Exception) { return null; }
    // Skip captions that cannot be read completely. A truncated title is not a match.
    var text = new StringBuilder(32768);
    int length = GetWindowText(window, text, text.Capacity);
    if (length <= 0 || length >= text.Capacity - 1) return null;
    return new WindowTarget { Handle = window, ProcessId = pid, Title = text.ToString() };
  }

  public static WindowTarget[] FindWindows(string application, string title, string policy, int limit) {
    var matches = new List<WindowTarget>(2);
    EnumWindows(delegate(IntPtr window, IntPtr context) {
      var candidate = ReadWindow(window, application);
      if (candidate == null) return true;
      var comparison = StringComparison.OrdinalIgnoreCase;
      bool matchesTitle = String.IsNullOrEmpty(title)
        || (policy == "strict" && String.Equals(candidate.Title, title, comparison))
        || (policy == "prefix" && candidate.Title.StartsWith(title, comparison))
        || (policy == "contains" && candidate.Title.IndexOf(title, comparison) >= 0);
      if (matchesTitle) matches.Add(candidate);
      return matches.Count < limit;
    }, IntPtr.Zero);
    return matches.ToArray();
  }

  public static bool StillMatches(WindowTarget target, string application) {
    var current = ReadWindow(target.Handle, application);
    return current != null && current.ProcessId == target.ProcessId
      && String.Equals(current.Title, target.Title, StringComparison.Ordinal);
  }
}
'@
if ([KyberionCapture]::SetThreadDpiAwarenessContext([IntPtr]::new(-4)) -eq [IntPtr]::Zero) {
  throw 'Per-monitor DPI awareness unavailable'
}
$mode = $env:WINDOWS_DESKTOP_CAPTURE_MODE
$named = $mode -eq 'named_window'
$windowCapture = $named -or $mode -eq 'focused_window'
if ($named -or $mode -eq 'list_windows') {
  $request = ConvertFrom-Json -InputObject $env:WINDOWS_DESKTOP_CAPTURE_TARGET
  $limit = if ($named) { 2 } else { 256 }
  $candidates = [KyberionCapture]::FindWindows($request.application, $request.title, $request.matchPolicy, $limit)
  if (-not $named) {
    [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @($candidates | ForEach-Object { $_.Title })))
    return
  }
  if ($candidates.Count -ne 1) {
    if ($candidates.Count -gt 1) { [Console]::WriteLine('window_target_ambiguous') }
    else { [Console]::WriteLine('window_target_unavailable') }
    return
  }
  $target = $candidates[0]
  $window = $target.Handle
} elseif ($windowCapture) {
  $window = [KyberionCapture]::GetForegroundWindow()
}
if ($windowCapture) {
  $rect = New-Object KyberionCapture+Rect
  if ($window -eq [IntPtr]::Zero -or -not [KyberionCapture]::GetWindowRect($window, [ref]$rect)) {
    if ($named) { [Console]::WriteLine('window_target_unavailable') }
    else { [Console]::WriteLine('no_foreground_window') }
    return
  }
  $width = $rect.Right - $rect.Left
  $height = $rect.Bottom - $rect.Top
} else {
  $x = [KyberionCapture]::GetSystemMetrics(76)
  $y = [KyberionCapture]::GetSystemMetrics(77)
  $width = [KyberionCapture]::GetSystemMetrics(78)
  $height = [KyberionCapture]::GetSystemMetrics(79)
}
if ($width -le 0 -or $height -le 0 -or ([long]$width * $height) -gt 100000000) {
  throw 'Invalid or oversized capture bounds'
}
$bitmap = [Drawing.Bitmap]::new($width, $height)
try {
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  try {
    if ($windowCapture) {
      $dc = $graphics.GetHdc()
      try {
        if (($named -and -not [KyberionCapture]::StillMatches($target, $request.application)) -or
          -not [KyberionCapture]::PrintWindow($window, $dc, 2) -or
          ($named -and -not [KyberionCapture]::StillMatches($target, $request.application))) {
          [Console]::WriteLine('window_capture_unavailable')
          return
        }
      } finally { $graphics.ReleaseHdc($dc) }
    } else {
      $graphics.CopyFromScreen($x, $y, 0, 0, $bitmap.Size)
    }
  } finally { $graphics.Dispose() }
  $format = if ($env:WINDOWS_DESKTOP_CAPTURE_FORMAT -eq 'png') {
    [Drawing.Imaging.ImageFormat]::Png
  } else { [Drawing.Imaging.ImageFormat]::Jpeg }
  $stream = [IO.MemoryStream]::new()
  try {
    $bitmap.Save($stream, $format)
    [Console]::WriteLine([Convert]::ToBase64String($stream.ToArray()))
  } finally { $stream.Dispose() }
} finally { $bitmap.Dispose() }`;

export const WINDOWS_WAV_PLAYBACK_SCRIPT = `$player = [System.Media.SoundPlayer]::new($env:WINDOWS_DESKTOP_WAV_PATH)
try { $player.PlaySync() } finally { $player.Dispose() }`;

export const WINDOWS_DESKTOP_CAPABILITIES_SCRIPT = `if ([Environment]::UserInteractive) {
  Add-Type -AssemblyName System.Windows.Forms
  if ([Windows.Forms.Screen]::PrimaryScreen) { [Console]::WriteLine('screen') }
}
try {
  Add-Type -AssemblyName System.Speech
  [Console]::WriteLine('speech')
} catch {}
if ('System.Media.SoundPlayer' -as [type]) { [Console]::WriteLine('wav') }`;

export const WINDOWS_SPEAK_SCRIPT = `Add-Type -AssemblyName System.Speech
$request = ConvertFrom-Json -InputObject $env:WINDOWS_DESKTOP_SPEAK_REQUEST
$speaker = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  if ($request.voice) {
    $voice = $speaker.GetInstalledVoices() |
      Where-Object { $_.Enabled -and $_.VoiceInfo.Name -eq $request.voice } |
      Select-Object -First 1
    if ($voice) { $speaker.SelectVoice($voice.VoiceInfo.Name) }
  }
  $speaker.Speak($request.text)
} finally { $speaker.Dispose() }`;
