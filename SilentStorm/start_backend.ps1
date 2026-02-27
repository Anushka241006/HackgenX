$ErrorActionPreference = "Stop"

Set-Location "$PSScriptRoot\backend"

if (Test-Path ".venv\Scripts\Activate.ps1") {
  . ".\.venv\Scripts\Activate.ps1"
}

if (-not $env:MONGO_URI) {
  $env:MONGO_URI = "mongodb://127.0.0.1:27017"
}

if (-not $env:MONGO_DB_NAME) {
  $env:MONGO_DB_NAME = "wastetrack"
}

Write-Host "Starting backend on http://127.0.0.1:5000 ..."
python app.py
