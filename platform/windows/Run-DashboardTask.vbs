' Windows 예약 작업에서 대시보드 명령을 독립된 숨김 창으로 실행한다.
Option Explicit

Dim shell, command, status
If WScript.Arguments.Count <> 2 Then WScript.Quit 2

Set shell = CreateObject("WScript.Shell")
command = Chr(34) & WScript.Arguments(0) & Chr(34) & " -NoLogo -NoProfile -NonInteractive -EncodedCommand " & WScript.Arguments(1)
status = shell.Run(command, 0, True)
If status = -1073741510 Then WScript.Quit 1
WScript.Quit status
