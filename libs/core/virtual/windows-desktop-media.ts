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
using System.Runtime.InteropServices;
public static class KyberionCapture {
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
}
'@
if ([KyberionCapture]::SetThreadDpiAwarenessContext([IntPtr]::new(-4)) -eq [IntPtr]::Zero) {
  throw 'Per-monitor DPI awareness unavailable'
}
$focused = $env:WINDOWS_DESKTOP_CAPTURE_MODE -eq 'focused_window'
if ($focused) {
  $window = [KyberionCapture]::GetForegroundWindow()
  $rect = New-Object KyberionCapture+Rect
  if ($window -eq [IntPtr]::Zero -or -not [KyberionCapture]::GetWindowRect($window, [ref]$rect)) {
    [Console]::WriteLine('no_foreground_window')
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
    if ($focused) {
      $dc = $graphics.GetHdc()
      try {
        if (-not [KyberionCapture]::PrintWindow($window, $dc, 2)) {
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
