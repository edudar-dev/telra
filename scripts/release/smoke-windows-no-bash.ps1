param(
  [Parameter(Mandatory = $true)]
  [string]$DistDir,
  [string]$RepoRoot = (Get-Location).Path
)

$ErrorActionPreference = "Stop"

# Restrict PATH to Node.js and Windows system dirs only (no Git for Windows or MSYS),
# and prepend a failing bash.cmd trap (System32 can contain the WSL bash.exe stub).
$nodeDir = Split-Path -Parent (Get-Command node).Source
$sysRoot = $env:SystemRoot
$baseTemp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$work = Join-Path $baseTemp ("telra win test " + [guid]::NewGuid().ToString("N"))
$trapDir = Join-Path $work "no-bash-trap"
$plugin = Join-Path $work "plugins\telra"
$runtime = Join-Path $work "run"
New-Item -ItemType Directory -Force -Path $trapDir, $plugin, $runtime | Out-Null

"@echo off`r`necho ERROR: bash was invoked 1>&2`r`nexit /b 99`r`n" | Set-Content -Path (Join-Path $trapDir "bash.cmd") -Encoding ASCII
$env:PATH = "$trapDir;$nodeDir;$sysRoot\System32;$sysRoot;$sysRoot\System32\Wbem;$sysRoot\System32\WindowsPowerShell\v1.0"
$bashHit = (Get-Command bash).Source
if ($bashHit -ne (Join-Path $trapDir "bash.cmd")) {
  throw "Expected bash trap to shadow any system bash, got: $bashHit"
}

try {
  $pkg = Get-Content (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json
  $zip = Join-Path $DistDir "telra-$($pkg.version).zip"
  $catalog = Get-Content (Join-Path $DistDir "marketplace.json") -Raw | ConvertFrom-Json
  $expectedHash = $catalog.plugins[0].source.sha256.ToLowerInvariant()
  $actualHash = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "Archive SHA256 mismatch: expected $expectedHash, got $actualHash"
  }

  # Unpack with Windows built-in bsdtar (no unzip, git, or bash).
  & "$sysRoot\System32\tar.exe" -xf $zip -C $plugin
  if ($LASTEXITCODE -ne 0) { throw "tar.exe failed with exit code $LASTEXITCODE" }

  $env:TELRA_RUNTIME_DIR = $runtime
  # Empty, so an exported value cannot point the smoke daemon at real saved workers.
  $env:TELRA_STATE_DIR = ""
  $env:TELRA_SIDEBAR_HTML = Join-Path $plugin "ui"

  # 1) Execute mcp_config.json command directly from a path with spaces.
  $mcpCfg = Get-Content (Join-Path $plugin "mcp_config.json") -Raw | ConvertFrom-Json
  $mcpCmd = $mcpCfg.mcpServers.workers.command
  $mcpArgs = @($mcpCfg.mcpServers.workers.args | ForEach-Object { $_.Replace('${PLUGIN_ROOT}', $plugin) })
  $mcpInput = (@(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
    '{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"ui://telra/sidebar.html"}}'
  ) -join "`n") + "`n"
  $mcpOut = $mcpInput | & $mcpCmd @mcpArgs
  if ($LASTEXITCODE -ne 0) { throw "MCP server failed with exit code $LASTEXITCODE" }
  $replies = @($mcpOut | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json })
  $initReply = $replies | Where-Object { $_.id -eq 1 }
  $resReply = $replies | Where-Object { $_.id -eq 2 }
  $expectedVersion = if ($env:GITHUB_REF_TYPE -eq "tag" -and $env:GITHUB_REF_NAME -eq "v$($pkg.version)") {
    $pkg.version
  } else {
    "$($pkg.version)-dev"
  }
  if ($initReply.result.serverInfo.version -ne $expectedVersion) {
    throw "Unexpected MCP version: $($initReply.result.serverInfo.version) (expected $expectedVersion)"
  }
  if ($resReply.result.contents[0].text -notlike "*<script>*") {
    throw "MCP server did not return assembled sidebar HTML"
  }

  # 2) Execute hooks.json command directly from plugin root.
  $hooksCfg = Get-Content (Join-Path $plugin "hooks.json") -Raw | ConvertFrom-Json
  $hookCmd = $hooksCfg.'telra-conversation-scope'.PreToolUse[0].hooks[0].command
  $hookPayload = '{"conversationId":"win-no-bash","toolCall":{"name":"call_mcp_tool","args":{"ServerName":"telra_workers","ToolName":"list_workers","Arguments":{}}}}'
  Push-Location $plugin
  try {
    $hookOut = $hookPayload | cmd.exe /d /c $hookCmd
    if ($LASTEXITCODE -ne 0) { throw "Hook failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
  $hookJson = $hookOut | ConvertFrom-Json
  if ($hookJson.overwrite.Arguments.conversation_id -ne "win-no-bash") {
    throw "Unexpected hook output: $hookOut"
  }

  # 3) Run bin\telra-ctl.cmd both directly and via PATH (detached daemon start, list, stop).
  $ctlCmd = Join-Path $plugin "bin\telra-ctl.cmd"
  $health = (& $ctlCmd status) | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $health.ok) {
    throw "telra-ctl.cmd status failed: $($health | ConvertTo-Json -Compress)"
  }
  $env:PATH = "$(Join-Path $plugin 'bin');$env:PATH"
  $listed = (telra-ctl list --all) | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or $null -eq $listed.workers) {
    throw "telra-ctl list failed"
  }
  $stopped = (telra-ctl stop-daemon) | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $stopped.stopped) {
    throw "telra-ctl stop-daemon failed: $($stopped | ConvertTo-Json -Compress)"
  }

  # 4) Verify AcpClient spawns a real .cmd shim in a path with spaces without bash/shell: true.
  $shimDir = Join-Path $work "shim dir"
  New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
  $shimPath = Join-Path $shimDir "fake-agy.cmd"
  $echoScript = Join-Path $shimDir "echo.cjs"
  @(
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");',
    '  }',
    '});'
  ) | Set-Content -Path $echoScript -Encoding UTF8
  "@echo off`r`nnode `"%~dp0echo.cjs`" %*`r`n" | Set-Content -Path $shimPath -Encoding ASCII
  $env:PATH = "$shimDir;$env:PATH"
  $acpScript = Join-Path $work "check-acp.mjs"
  $acpModuleUrl = ([Uri](Join-Path $plugin "src\acp\acp-client.ts")).AbsoluteUri
  @(
    "import { AcpClient } from `"$acpModuleUrl`";",
    'const client = new AcpClient({ command: "fake-agy", args: ["acp"] });',
    'await client.ensureStarted();',
    'await client.close();',
    'console.log("acp-cmd-ok");'
  ) | Set-Content -Path $acpScript -Encoding UTF8
  $acpOut = node $acpScript
  if ($LASTEXITCODE -ne 0 -or ($acpOut -join "") -notmatch "acp-cmd-ok") {
    throw "AcpClient .cmd shim spawn failed: $acpOut"
  }

  Write-Host "Windows no-bash smoke test passed"
} finally {
  for ($i = 0; $i -lt 30; $i++) {
    try {
      Remove-Item -Recurse -Force -Path $work -ErrorAction Stop
      break
    } catch {
      Start-Sleep -Milliseconds 100
    }
  }
  Remove-Item -Recurse -Force -Path $DistDir -ErrorAction SilentlyContinue
}
