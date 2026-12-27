# Put production secrets on the VM without them passing through anyone else.
#
#   powershell -File deploy\set-secrets.ps1
#
# Asks for each value (typing is hidden). Press Enter on a blank line to skip
# one and leave whatever is already set. Values go straight over `gcloud
# compute ssh` into ~/salepilot/.env.production (chmod 600), then the backend
# is recreated so it reads them, and its health is checked. Nothing is
# written to this PC.
param(
    [string]$Vm = "salepilot-prod",
    [string]$Zone = "us-central1-a",
    [string]$Project = "indigo-lotus-475519-b6"
)
$ErrorActionPreference = "Stop"

$fields = @(
    @{ k = "BREVO_API_KEY";        q = "Email: Brevo API key (Brevo > SMTP & API > API keys). Use this OR the SMTP fields"; secret = $true },
    @{ k = "SMTP_HOST";            q = "Email: SMTP host (e.g. smtp-relay.brevo.com or smtp.gmail.com)" },
    @{ k = "SMTP_PORT";            q = "Email: SMTP port (587 usually)" },
    @{ k = "SMTP_SECURE";          q = "Email: SMTP_SECURE (false for 587, true for 465)" },
    @{ k = "SMTP_USER";            q = "Email: SMTP username" },
    @{ k = "SMTP_PASS";            q = "Email: SMTP password / app password"; secret = $true },
    @{ k = "SMTP_FROM";            q = "Email: From address (e.g. SalePilot <no-reply@salepilot.space>)" },
    @{ k = "EMAIL_FROM";           q = "Email: sender address for Brevo (e.g. no-reply@salepilot.space)" },
    @{ k = "LENCO_WEBHOOK_SECRET"; q = "Lenco: webhook secret (Lenco dashboard > Webhooks)"; secret = $true },
    @{ k = "TURNSTILE_SECRET_KEY"; q = "Sign-up bot check: Cloudflare Turnstile SECRET key (only after the web app is live with the site key)"; secret = $true },
    @{ k = "SENTRY_DSN";           q = "Sentry: backend DSN (sentry.io > Project > Client Keys)" },
    @{ k = "CLOUDINARY_CLOUD_NAME"; q = "Cloudinary: cloud name" },
    @{ k = "CLOUDINARY_API_KEY";   q = "Cloudinary: API key" },
    @{ k = "CLOUDINARY_API_SECRET"; q = "Cloudinary: API secret"; secret = $true }
)

$set = [ordered]@{}
foreach ($f in $fields) {
    if ($f.secret) {
        $ss = Read-Host "$($f.q)" -AsSecureString
        $v = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss))
    } else {
        $v = Read-Host "$($f.q)"
    }
    if ($v.Trim()) { $set[$f.k] = $v.Trim() }
}
if ($set.Count -eq 0) { Write-Host "Nothing entered; nothing changed."; exit 0 }

# KEY<TAB>base64(value) per line, so no value can break the remote shell.
$lines = ($set.GetEnumerator() | ForEach-Object {
    "$($_.Key)`t$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Value)))"
}) -join "`n"
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($lines))

$remote = @"
set -e
cd ~/salepilot
cp .env.production .env.production.bak-`$(date +%Y%m%d-%H%M%S); chmod 600 .env.production.bak-*
echo $payload | base64 -d | while IFS=`$'\t' read -r k v; do
  val=`$(echo "`$v" | base64 -d)
  grep -v "^`$k=" .env.production > .env.tmp || true
  printf '%s=%s\n' "`$k" "`$val" >> .env.tmp
  mv .env.tmp .env.production; echo "set `$k"
done
chmod 600 .env.production
sudo docker compose -f docker-compose.prod.yml up -d --no-build --no-deps --force-recreate backend >/dev/null 2>&1
for i in `$(seq 1 30); do sudo docker exec salepilot-backend wget -qO- localhost:5000/api/health 2>/dev/null | grep -q '"database":"up"' && { echo HEALTH_OK; break; }; sleep 2; done
sudo docker logs salepilot-backend 2>&1 | grep -iE 'sentry|LENCO_WEBHOOK|smtp|brevo|cloudinary|mail' | tail -8
"@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remote.Replace("`r", "")))
gcloud compute ssh $Vm --zone $Zone --project $Project --command "echo $b64 | base64 -d | bash"
$set.Clear()
