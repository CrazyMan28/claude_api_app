; Forge installer hooks (electron-builder nsis.include).
;
; Installing a new Forge over a running one must not leave the old computer-use engine
; behind: on Windows the engine (python running forge_launch.py) is not ended with Forge,
; and a leftover engine keeps serving the old build's code. So before installing:
;   - remember whether Forge was running,
;   - close Forge,
;   - stop every Forge computer-use engine (only processes started through forge_launch.py;
;     Cindro's engine and any other python are never touched).
; After installing, Forge is started again if it was running (the finish page's "Run Forge"
; box does this in an interactive install; a silent install does it here).

Var forgeWasRunning

!macro forgeStopAll
  nsExec::Exec `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "if (Get-Process -Name Forge -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"`
  Pop $0
  ${if} $0 == 1
    StrCpy $forgeWasRunning 1
  ${endif}
  nsExec::Exec `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process -Name Forge -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process -Filter \"Name='python.exe' or Name='pythonw.exe'\" | Where-Object { $$_.CommandLine -match 'forge_launch\.py' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
  Sleep 1000
!macroend

!macro customInit
  StrCpy $forgeWasRunning 0
  !insertmacro forgeStopAll
!macroend

!macro customUnInit
  !insertmacro forgeStopAll
!macroend

!macro customInstall
  ${if} ${Silent}
  ${andif} $forgeWasRunning == 1
    Exec `"$INSTDIR\${APP_EXECUTABLE_FILENAME}"`
  ${endif}
!macroend
