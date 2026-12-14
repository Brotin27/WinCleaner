Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
serverJs = baseDir & "\server.js"
args = ""
For Each arg In WScript.Arguments
    args = args & " """ & arg & """"
Next
On Error Resume Next
shell.Run "node """ & serverJs & """" & args, 0, False
If Err.Number <> 0 Then
    MsgBox "WinCleaner needs Node.js, which was not found on this PC." & vbCrLf & _
        "Install it from https://nodejs.org and open WinCleaner again.", vbExclamation, "WinCleaner"
End If
