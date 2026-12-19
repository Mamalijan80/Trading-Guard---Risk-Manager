' ============================================================================
'  Mamal-Trading Cockpit - Autostart (unsichtbar, kein Fenster)
' ============================================================================
'  WOHIN DAMIT: NICHT diese Datei in den Autostart-Ordner kopieren, sondern
'  eine VERKNUEPFUNG darauf. Dann bleibt die Datei hier im Repo die einzige
'  Fassung, und eine Korrektur wirkt ueberall.
'
'    Autostart-Ordner oeffnen:  Windows+R  ->  shell:startup
'    Rechtsklick auf diese Datei -> Verknuepfung erstellen -> dorthin ziehen.
'
'  WARUM NICHT KOPIEREN: Die bisherige Fassung lag NUR im Autostart-Ordner
'  und nicht im Repo - mit fest eingetragenem Pfad auf einen bestimmten PC.
'  Beim Umzug auf den VPS waere sie weggeblieben, und niemand haette es
'  bemerkt, bis nach dem ersten Neustart kein Schutz mehr lief. Dasselbe
'  Muster wie bei jscheck.py, das in einem Sitzungsordner lag und weg war,
'  als es gebraucht wurde.
'
'  Diese Fassung findet server.js neben sich selbst - sie laeuft also auf
'  jedem Rechner, ohne dass ein Pfad angepasst werden muss.
'
'  AUTOSTART ENTFERNEN: die Verknuepfung im Autostart-Ordner loeschen.
'  LAUFENDES COCKPIT BEENDEN: im Task-Manager wscript.exe beenden, sonst
'  startet die Schleife unten den Server sofort wieder.
'
'  WICHTIG ZUM ERWARTUNGSRAHMEN: Autostart heisst "startet nach dem Anmelden".
'  Startet die Maschine neu und es meldet sich NIEMAND an, laeuft weder
'  MetaTrader noch dieses Cockpit - der Schutz ist dann aus, ohne Warnung.
'  Auf einem Server gehoert darum eine automatische Anmeldung dazu.
'
'  ---------------------------------------------------------------------------
'  v0.75-fix: WARTEN AUF DIE ADRESSE, UND NICHT AUFGEBEN
'
'  Zwei Luecken, die beide dasselbe Ergebnis hatten - kein Schutz, keine
'  Meldung, niemand merkt es:
'
'  1. SEIT DEM FERNZUGRIFF bindet der Server nicht mehr an 127.0.0.1, sondern
'     an die Adresse im privaten Netz (MAMAL_BIND in .env.local, z.B. eine
'     Tailscale-Adresse). Die vergibt Windows aber ERST, wenn der Dienst
'     hochgelaufen ist - und das dauert nach einem Neustart laenger als die
'     Anmeldung. Node bekam dann EADDRNOTAVAIL und starb sofort. Unsichtbar,
'     weil dieses Skript bewusst ohne Fenster startet. Darum wartet es jetzt,
'     bis die Adresse wirklich auf einer Netzwerkkarte liegt.
'
'  2. STIRBT DER SERVER SPAETER, kam nie wieder einer. Ein einziger Absturz
'     um drei Uhr nachts liess das Konto bis zum naechsten Hinsehen
'     unbewacht. Jetzt laeuft er in einer Schleife mit wachsender Pause:
'     schnelle Fehlstarts (Konfigurationsfehler) haemmern nicht, ein echter
'     Absturz ist in Sekunden geheilt.
'
'  Beides schreibt nach autostart.log neben dieser Datei - die einzige Spur,
'  die man nach einem Neustart noch lesen kann. Die Datei wird bei 5 MB
'  verworfen und neu begonnen.
' ============================================================================

On Error Resume Next

Dim sh, fso, dir, srv, envf, logf, bind, i, ok
Set sh  = CreateObject("Wscript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' Der eigene Ordner - aufgeloest ueber den Pfad DIESER Datei, nicht ueber die
'   Verknuepfung, die auf sie zeigt. Damit ist der Pfad nirgends eingetragen.
dir  = fso.GetParentFolderName(WScript.ScriptFullName)
srv  = fso.BuildPath(dir, "server.js")
envf = fso.BuildPath(dir, ".env.local")
logf = fso.BuildPath(dir, "autostart.log")

TrimLog logf
WriteLog logf, "=== Autostart " & Now & " ==="

' --- 1. Auf server.js warten ------------------------------------------------
' Liegt das Projekt in OneDrive, ist der Ordner beim Anmelden womoeglich noch
'   nicht eingehaengt. Bis zu zwei Minuten warten. Auf einem Server ohne
'   OneDrive ist die Datei sofort da und die Schleife endet beim ersten Durchlauf.
ok = False
For i = 1 To 24
  If fso.FileExists(srv) Then
    ok = True
    Exit For
  End If
  WScript.Sleep 5000
Next
If Not ok Then
  WriteLog logf, "ABBRUCH: server.js nicht gefunden in " & dir
  WScript.Quit 1
End If

' --- 2. Auf die Bindeadresse warten -----------------------------------------
' Nur wenn ueberhaupt an etwas anderes als Loopback gebunden wird. Wer lokal
'   arbeitet, wartet hier keine Sekunde.
bind = ReadBind(envf)
If bind <> "" And Not IsLoopback(bind) Then
  ok = False
  For i = 1 To 60                      ' bis zu fuenf Minuten
    If IpIsUp(bind) Then
      ok = True
      Exit For
    End If
    WScript.Sleep 5000
  Next
  If ok Then
    WriteLog logf, "Adresse " & bind & " ist da."
  Else
    ' Trotzdem starten: der Server meldet den echten Fehler in dieselbe Datei,
    '   und das ist mehr wert als ein stilles Nichts.
    WriteLog logf, "WARNUNG: " & bind & " kam in fuenf Minuten nicht. Starte trotzdem."
  End If
End If

' --- 3. Starten und am Leben halten -----------------------------------------
sh.Environment("PROCESS")("MAMAL_QUIETSTART") = "1"
sh.CurrentDirectory = dir

Dim cmdline, t0, dur, pause
cmdline = "cmd /c node server.js >> " & Chr(34) & logf & Chr(34) & " 2>&1"
pause   = 10000

Do
  TrimLog logf
  WriteLog logf, "--- Start " & Now & " ---"
  t0 = Timer
  sh.Run cmdline, 0, True              ' True = warten, bis der Server endet
  dur = Timer - t0
  If dur < 0 Then dur = dur + 86400    ' Timer springt um Mitternacht auf 0
  If dur < 30 Then
    ' Unter 30 Sekunden ist kein Absturz, sondern ein Startfehler. Pause
    '   verdoppeln, damit eine kaputte Konfiguration das Protokoll nicht flutet.
    If pause < 60000 Then pause = pause * 2
  Else
    pause = 10000
  End If
  WriteLog logf, "--- Server beendet nach " & Int(dur) & " s, neuer Versuch in " & Int(pause / 1000) & " s ---"
  WScript.Sleep pause
Loop

' ============================================================================
'  Hilfsroutinen
' ============================================================================

' MAMAL_BIND aus .env.local lesen. Bewusst ein eigener, winziger Parser: das
'   Skript laeuft, bevor Node laeuft, und darf von ihm nichts erwarten.
Function ReadBind(p)
  Dim f, line
  ReadBind = ""
  If Not fso.FileExists(p) Then Exit Function
  Set f = fso.OpenTextFile(p, 1)
  Do Until f.AtEndOfStream
    line = Trim(f.ReadLine)
    If LCase(Left(line, 11)) = "mamal_bind=" Then
      ReadBind = Trim(Mid(line, 12))
      ReadBind = Replace(ReadBind, Chr(34), "")
      ReadBind = Replace(ReadBind, "'", "")
    End If
  Loop
  f.Close
End Function

' 0.0.0.0 zaehlt hier mit: an "alle Adressen" kann der Server immer binden,
'   da gibt es nichts abzuwarten.
Function IsLoopback(ip)
  Dim s
  s = LCase(Trim(ip))
  IsLoopback = (s = "127.0.0.1" Or s = "::1" Or s = "localhost" Or s = "0.0.0.0")
End Function

' Liegt diese Adresse schon auf einer Netzwerkkarte? Ueber WMI statt ping:
'   ping antwortet auf eine fremde Adresse unter Umstaenden auch dann, wenn
'   sie lokal gar nicht vergeben ist - und genau das wollen wir wissen.
Function IpIsUp(ip)
  Dim wmi, cols, c, a
  IpIsUp = False
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  If wmi Is Nothing Then Exit Function
  Set cols = wmi.ExecQuery("SELECT IPAddress FROM Win32_NetworkAdapterConfiguration WHERE IPEnabled=True")
  For Each c In cols
    If Not IsNull(c.IPAddress) Then
      For Each a In c.IPAddress
        If Trim(a) = Trim(ip) Then IpIsUp = True
      Next
    End If
  Next
End Function

Sub WriteLog(p, msg)
  Dim f
  Set f = fso.OpenTextFile(p, 8, True)
  If Not f Is Nothing Then
    f.WriteLine msg
    f.Close
  End If
End Sub

Sub TrimLog(p)
  If Not fso.FileExists(p) Then Exit Sub
  If fso.GetFile(p).Size > 5242880 Then fso.DeleteFile p, True
End Sub
