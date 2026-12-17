# Deploy the backend to the production VM WITHOUT compiling on it.
#
#   powershell -File deploy\deploy.ps1            # deploys origin/main
#   powershell -File deploy\deploy.ps1 -Ref abc123
#
# The image is built HERE (Docker Desktop) from a clean `git archive` of the
# ref, so uncommitted local edits never ship. It is shipped to the VM as a
# tarball and loaded; the VM only restarts the container (~10s), so the API
# no longer goes down for minutes while an e2-micro runs tsc.
param(
    [string]$Ref = "origin/main",
    [string]$Vm = "salepilot-prod",
    [string]$Zone = "us-central1-a",
    [string]$Project = "indigo-lotus-475519-b6"
)
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

git fetch origin --quiet
$sha = (git rev-parse --short $Ref).Trim()
$tar = Join-Path $env:TEMP "salepilot-backend-$sha.tar"
Write-Host "Building $sha for linux/amd64..."

$ctx = Join-Path $env:TEMP "sp-ctx-$sha.tar"
git archive --format=tar -o $ctx $sha
cmd /c "docker build --platform linux/amd64 -t salepilot-backend:latest -t salepilot-backend:$sha - < `"$ctx`""
if ($LASTEXITCODE) { throw "docker build failed" }
docker save -o $tar salepilot-backend:latest salepilot-backend:$sha
if ($LASTEXITCODE) { throw "docker save failed" }

Write-Host "Uploading $([math]::Round((Get-Item $tar).Length/1MB)) MB..."
gcloud compute scp $tar "${Vm}:/tmp/backend.tar" --zone $Zone --project $Project
if ($LASTEXITCODE) { throw "upload failed" }

# Remote script goes over base64: PowerShell eats inner quotes on --command.
$remote = @"
set -e
sudo docker load -i /tmp/backend.tar | tail -1 && rm /tmp/backend.tar
cd ~/salepilot/s-back && git fetch -q origin && git checkout -q --detach $sha
cp ~/salepilot/s-back/deploy/prod/docker-compose.prod.yml ~/salepilot/docker-compose.prod.yml
cd ~/salepilot && sudo docker compose -f docker-compose.prod.yml config -q
sudo docker compose -f docker-compose.prod.yml up -d --no-build --no-deps --force-recreate backend
for i in `$(seq 1 30); do sudo docker exec salepilot-backend wget -qO- localhost:5000/api/health 2>/dev/null | grep -q '"database":"up"' && { echo DEPLOY_OK $sha; break; }; sleep 2; done
sudo docker image prune -f >/dev/null
"@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remote.Replace("`r", "")))
$out = gcloud compute ssh $Vm --zone $Zone --project $Project --command "echo $b64 | base64 -d | bash"
$out
foreach ($f in $tar, $ctx) { try { [IO.File]::Delete($f) } catch {} }
if (-not ($out -match "DEPLOY_OK $sha")) { throw "Health check did not pass after deploy - check: sudo docker logs salepilot-backend" }
Write-Host "Live: $sha"
