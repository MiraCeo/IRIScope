# Windows desktop acceptance. Without -Install this ONLY builds an isolated local marketplace.
[CmdletBinding()]
param([switch]$Install, [string]$CodexPath)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) { throw 'Node.js 20+ is required.' }
if ($Install) {
    if (-not $CodexPath) {
        try {
            foreach ($pkg in (Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Sort-Object Version -Descending)) {
                $candidate = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
                if (Test-Path -LiteralPath $candidate -PathType Leaf) { $CodexPath = $candidate; break }
            }
        } catch { Write-Verbose $_ }
    }
    if (-not $CodexPath) {
        $CodexPath = (Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    }
    if (-not $CodexPath -or -not (Test-Path -LiteralPath $CodexPath -PathType Leaf)) {
        throw 'Specify -CodexPath with the absolute path to codex.exe.'
    }
    $ms = & $CodexPath plugin marketplace list --json | Out-String | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $null -eq $ms) { throw 'Cannot verify existing marketplaces.' }
    if ($ms.marketplaces | Where-Object { $_.name -eq 'iriscope-local' }) {
        throw 'iriscope-local is already registered. No changes made.'
    }
}
$folder = Join-Path $root ('dist\lab-' + [Guid]::NewGuid().ToString('N').Substring(0,12))
$market = Join-Path $folder 'market'
& $node (Join-Path $root 'scripts\build-codex.mjs') --out $market
if ($LASTEXITCODE -ne 0) { throw 'Market build failed.' }
$cfg = Join-Path $market 'plugins\iriscope\.mcp.json'
$json = [IO.File]::ReadAllText($cfg) | ConvertFrom-Json
$envMap = [pscustomobject]@{
    IRIS_CONFIG = (Join-Path $folder 'settings\config.json')
    IRIS_VAULT = (Join-Path $folder 'vault')
}
$json.mcpServers.iriscope | Add-Member -MemberType NoteProperty -Name env -Value $envMap
[IO.File]::WriteAllText($cfg, ($json | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
Write-Host "Testing Vault: $($envMap.IRIS_VAULT)"
if (-not $Install) { Write-Host 'Build only. Nothing installed.'; return }
& $CodexPath plugin marketplace add $market
if ($LASTEXITCODE -ne 0) { throw 'Marketplace registration failed.' }
& $CodexPath plugin add iriscope@iriscope-local
if ($LASTEXITCODE -ne 0) { throw 'Plugin installation failed.' }
Write-Host 'Installed IRIScope with a dedicated test Vault. Open IRIS Vault in a new conversation.'
