// Windows Script Host (JScript, not an ES module): prints `pid ppid` for every process.
var rows = GetObject("winmgmts:").ExecQuery("SELECT ProcessId, ParentProcessId FROM Win32_Process");
for (var each = new Enumerator(rows); !each.atEnd(); each.moveNext()) {
  var row = each.item();
  WScript.Echo(row.ProcessId + " " + row.ParentProcessId);
}
