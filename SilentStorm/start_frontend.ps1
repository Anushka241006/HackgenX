$ErrorActionPreference = "Stop"

Set-Location "$PSScriptRoot\Frontend"

Write-Host "Starting frontend on http://127.0.0.1:5500/auth.html ..."
python -m http.server 5500
