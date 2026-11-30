# Allow the agent host, and nobody else, to reach the ASR and TTS ports on this machine's LAN address.
# Run in an Administrator PowerShell. Safe to run twice. Touches no other rule. Undo: unexpose-firewall.ps1
#
#   .\expose-firewall.ps1 -LocalAddress 192.168.1.50 -AgentHosts 192.168.1.20      (example addresses)
#
# The forwarding itself needs no admin rights: lan_fwd.py does it.
param(
  [Parameter(Mandatory = $true)][string]$LocalAddress,
  [Parameter(Mandatory = $true)][string[]]$AgentHosts,
  [int[]]$Ports = @(8001, 8002),
  [string]$RuleName = 'VoiceAudioAgentHostsOnly'
)
$ErrorActionPreference = 'Stop'
if (-not (Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name $RuleName -DisplayName 'Voice ASR/TTS - agent hosts only' `
    -Description "ASR and TTS in WSL. Allows only: $($AgentHosts -join ', '). Undo: unexpose-firewall.ps1" `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Ports -LocalAddress $LocalAddress `
    -RemoteAddress $AgentHosts -Profile Any | Out-Null
}
Get-NetFirewallRule -Name $RuleName | Select-Object Name, DisplayName, Enabled, Direction, Action
