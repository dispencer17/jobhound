; Job Hound's hooks in Tauri's NSIS installer (bundle.windows.nsis.installerHooks
; in tauri.conf.json). Tauri's template inserts each macro at its place.
;
; Why: the installer copies the new version's files over the old ones, and an
; update (/UPDATE, how the shell's "Restart to update" runs it) never
; uninstalls first. A file the old version shipped and the new one does not
; would stay in server\. The server has nested node_modules folders, and Node
; loads a nested copy before a hoisted one, so a package the new version
; moved, upgraded or dropped (for a security fix, say) could still be the one
; its server loads. So the old server folder is removed whole before the new
; one is copied, on every install, once nothing runs from it.
;
; The data is never here (it is in %APPDATA%\JobHound); server\ holds only
; what the installer itself put there. test/installer-hooks.test.mjs reads
; this file; scripts/verify-update.mjs proves it on an installed update.

!macro NSIS_HOOK_PREINSTALL
  ; The program first: Tauri's own check, which asks the user to close it, or
  ; ends it in passive and silent mode. (The template runs the same check
  ; again right after this hook; by then there is nothing to close.) For an
  ; update the shell has already stopped its server and ended.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ${If} ${FileExists} "$INSTDIR\server\*.*"
    Push $R0
    ; Windows will not delete a program that is running, so once node.exe
    ; can be deleted no server runs from this folder. One the closed
    ; program's job is still ending gets up to ten seconds.
    StrCpy $R0 0
    ${Do}
      Delete "$INSTDIR\server\node.exe"
      ${IfNot} ${FileExists} "$INSTDIR\server\node.exe"
        ${Break}
      ${EndIf}
      IntOp $R0 $R0 + 1
      ${If} $R0 >= 40
        ${Break}
      ${EndIf}
      Sleep 250
    ${Loop}
    ${If} ${FileExists} "$INSTDIR\server\node.exe"
      ; Something else still runs it: its files are replaced as before,
      ; rather than removed from under it.
      DetailPrint "A server still runs from $INSTDIR\server: its files are replaced, not removed first."
    ${Else}
      RMDir /r "$INSTDIR\server"
    ${EndIf}
    Pop $R0
  ${EndIf}
!macroend
