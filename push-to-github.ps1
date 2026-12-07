# Push this repository to GitHub.
#
# The git credential currently stored on this machine is a READ-ONLY
# fine-grained PAT, so every write (repo create, contents write, git push)
# returns HTTP 403. Supply a token that can write, then run this script.
#
#   $env:GITHUB_TOKEN = 'github_pat_...'
#   .\push-to-github.ps1
#
# Token needs, on the target repository:
#   - Contents: Read and write      (push commits)
#   - Administration: Read and write (only if the script must create the repo)
#
# The token is used for this one push and is never written to disk.

param(
    [string]$Owner = 'vdg284',
    [string]$Repo  = 'DSH-plug'
)

$ErrorActionPreference = 'Stop'

if (-not $env:GITHUB_TOKEN) {
    Write-Error 'Set $env:GITHUB_TOKEN to a token with Contents: write before running.'
    exit 1
}

$root = $PSScriptRoot
$remote = "https://github.com/$Owner/$Repo.git"

# Check the token before touching git, so a bad token fails with a clear reason.
$headers = @{
    Authorization          = "token $env:GITHUB_TOKEN"
    'User-Agent'           = 'dsh-plugins-push'
    Accept                 = 'application/vnd.github+json'
}
try {
    $repoInfo = Invoke-RestMethod -Uri "https://api.github.com/repos/$Owner/$Repo" -Headers $headers
} catch {
    Write-Error "Cannot read $Owner/$Repo (HTTP $($_.Exception.Response.StatusCode.value__)). Does the repository exist, and does the token cover it?"
    exit 1
}

if (-not $repoInfo.permissions.push) {
    Write-Error "Token cannot push to $Owner/$Repo. Grant Contents: Read and write."
    exit 1
}
Write-Host "Token can push to $($repoInfo.full_name) (public=$(-not $repoInfo.private))"

# Credential helper must not intercept this push with the stored read-only token.
$env:GIT_TERMINAL_PROMPT = '0'
$basic = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("x-access-token:$env:GITHUB_TOKEN"))

git -C $root remote remove origin 2>$null
git -C $root remote add origin $remote
git -C $root -c http.extraheader="Authorization: Basic $basic" push -u origin main

if ($LASTEXITCODE -eq 0) {
    Write-Host "`nPushed. https://github.com/$Owner/$Repo"
} else {
    Write-Error 'Push failed.'
    exit $LASTEXITCODE
}
