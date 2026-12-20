<# Build and deploy with AWS SAM. Requires: AWS CLI v2, SAM CLI, Node 20+. No secrets are read or written here.
   .\scripts\deploy.ps1 -Stage prod -Region ap-south-1 [-OpsEmail you@example.com] [-FrontendOrigin https://app.amplify.app]
                        [-MaxActiveJourneys 2] [-ProviderQuotaAlarmThreshold 100] [-WatchTrains ""] [-QuotaResetDay 1]
   Any parameter you leave out keeps the value the stack already has (SAM would otherwise reset it to the template
   default, e.g. switching CORS off for the Amplify front end). Stops before deploying if any test fails. #>
param(
  [string]$Stage = "prod",
  [Parameter(Mandatory = $true)][string]$Region,
  [string]$OpsEmail,
  [string]$WatchTrains,
  [string]$QuotaResetDay,
  [string]$FrontendOrigin,
  [string]$MaxActiveJourneys,
  [string]$ProviderQuotaAlarmThreshold
)
$ErrorActionPreference = "Stop"
if ($Stage -notmatch '^[a-z0-9-]{1,16}$') { throw "Stage must match ^[a-z0-9-]{1,16}$" }
$stack = "fog-mode-$Stage"

function Invoke-Step([string]$what, [scriptblock]$cmd) {
  # Judge native tools by exit code only. With "Stop", Windows PowerShell 5.1 aborts on the first line a tool
  # writes to stderr when output is redirected, and npm and SAM print ordinary progress there.
  $ErrorActionPreference = "Continue"
  & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE). Stopped here." }
}

# Current parameter values of an existing stack (none on a first deploy).
$current = @{}
$prev = $ErrorActionPreference; $ErrorActionPreference = "Continue"
$json = aws cloudformation describe-stacks --region $Region --stack-name $stack --query "Stacks[0].Parameters" --output json 2>$null
$found = $LASTEXITCODE -eq 0
$ErrorActionPreference = $prev
if ($found -and $json) {
  ($json | Out-String | ConvertFrom-Json) | ForEach-Object { $current[$_.ParameterKey] = $_.ParameterValue }
}

$overrides = @("Stage=$Stage")
foreach ($name in "OpsEmail", "WatchTrains", "QuotaResetDay", "FrontendOrigin", "MaxActiveJourneys", "ProviderQuotaAlarmThreshold") {
  $v = $null
  if ($PSBoundParameters.ContainsKey($name)) { $v = $PSBoundParameters[$name] }
  elseif ($current.ContainsKey($name)) { $v = $current[$name] }
  # SAM rejects "Name=" with an empty value; every optional string parameter defaults to empty, so omit it.
  if ($v) { $overrides += "$name=$v" }
}
Write-Host "Parameters: $($overrides -join ' ')"

Invoke-Step "npm ci" { npm ci }
Invoke-Step "Tests and checks" { npm run validate }
Invoke-Step "Build" { npm run build }
Invoke-Step "sam deploy" {
  sam deploy --template-file template.yaml --stack-name $stack --region $Region `
    --capabilities CAPABILITY_IAM --resolve-s3 --no-confirm-changeset --no-fail-on-empty-changeset `
    --parameter-overrides $overrides
}
aws cloudformation describe-stacks --region $Region --stack-name $stack --query "Stacks[0].Outputs" --output table
