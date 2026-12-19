<#
 Deploys the static page to AWS Amplify Hosting by zip upload. No GitHub connection or token is needed,
 and nothing secret is involved: the page is public and the API address is not a secret.

   .\scripts\amplify-deploy.ps1 -Region ap-south-1 [-Stage prod] [-AppName fog-mode] [-Branch main] [-ApiBaseUrl https://....execute-api....amazonaws.com]

 -ApiBaseUrl defaults to the ApiBaseUrl output of the CloudFormation stack fog-mode-<Stage>.
 Re-run it after any change under src/web to publish a new version.
 Remember to allow the printed origin in the API (stack parameter FrontendOrigin, comma separated).
#>
param(
  [Parameter(Mandatory = $true)][string]$Region,
  [string]$Stage = "prod",
  [string]$AppName = "fog-mode",
  [string]$Branch = "main",
  [string]$ApiBaseUrl = ""
)
$ErrorActionPreference = "Stop"

function Invoke-Aws {
  $out = & aws @args
  if ($LASTEXITCODE -ne 0) { throw "aws $($args[0]) $($args[1]) failed" }
  return $out
}

if (-not $ApiBaseUrl) {
  $ApiBaseUrl = (Invoke-Aws cloudformation describe-stacks --region $Region --stack-name "fog-mode-$Stage" `
      --query "Stacks[0].Outputs[?OutputKey=='ApiBaseUrl'].OutputValue" --output text).Trim()
}
if (-not $ApiBaseUrl -or $ApiBaseUrl -eq "None") { throw "Could not determine the API base URL; pass -ApiBaseUrl." }

# 1. assemble the site (validates the API address and writes config.js)
$env:API_BASE_URL = $ApiBaseUrl
$env:AMPLIFY_OUT = "dist-web"
node scripts/amplify-build.mjs
if ($LASTEXITCODE -ne 0) { throw "site build failed" }

# 2. zip it
$zip = Join-Path ([IO.Path]::GetTempPath()) "fog-site.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path "dist-web\*" -DestinationPath $zip -Force

# 3. app (security headers come from customHttp.yml)
$appId = (Invoke-Aws amplify list-apps --region $Region --query "apps[?name=='$AppName'].appId | [0]" --output text).Trim()
if (-not $appId -or $appId -eq "None") {
  $appId = (Invoke-Aws amplify create-app --region $Region --name $AppName --platform WEB `
      --custom-headers file://customHttp.yml --query app.appId --output text).Trim()
  Write-Host "created Amplify app $appId"
} else {
  Invoke-Aws amplify update-app --region $Region --app-id $appId --custom-headers file://customHttp.yml | Out-Null
}

# 4. branch
$hasBranch = (Invoke-Aws amplify list-branches --region $Region --app-id $appId `
    --query "branches[?branchName=='$Branch'].branchName | [0]" --output text).Trim()
if (-not $hasBranch -or $hasBranch -eq "None") {
  Invoke-Aws amplify create-branch --region $Region --app-id $appId --branch-name $Branch --stage PRODUCTION | Out-Null
}

# 5. upload + publish
$dep = Invoke-Aws amplify create-deployment --region $Region --app-id $appId --branch-name $Branch --output json | ConvertFrom-Json
curl.exe -sS -f -T $zip $dep.zipUploadUrl
if ($LASTEXITCODE -ne 0) { throw "zip upload failed" }
Invoke-Aws amplify start-deployment --region $Region --app-id $appId --branch-name $Branch --job-id $dep.jobId | Out-Null

$status = ""
for ($i = 0; $i -lt 60; $i++) {
  $status = (Invoke-Aws amplify get-job --region $Region --app-id $appId --branch-name $Branch --job-id $dep.jobId `
      --query job.summary.status --output text).Trim()
  if ($status -in @("SUCCEED", "FAILED", "CANCELLED")) { break }
  Start-Sleep -Seconds 5
}
if ($status -ne "SUCCEED") { throw "Amplify deployment ended with status $status" }

$domain = (Invoke-Aws amplify get-app --region $Region --app-id $appId --query app.defaultDomain --output text).Trim()
Write-Host ""
Write-Host "Deployed: https://$Branch.$domain"
Write-Host "Allow this origin in the API: stack parameter FrontendOrigin = https://$Branch.$domain"
