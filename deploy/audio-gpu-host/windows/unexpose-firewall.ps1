# Remove the rule created by expose-firewall.ps1. Run in an Administrator PowerShell.
param([string]$RuleName = 'VoiceAudioAgentHostsOnly')
$ErrorActionPreference = 'Stop'
if (Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue) {
  Remove-NetFirewallRule -Name $RuleName
  "removed $RuleName"
} else {
  "$RuleName not present"
}
