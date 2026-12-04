param(
    [string]$SshTarget = $env:IMAGE_WEB_SSH_TARGET,
    [string]$WebUrl = $env:IMAGE_PUBLIC_ORIGIN
)

$ErrorActionPreference = 'Stop'
try {
    if (-not $SshTarget) { $SshTarget = Read-Host '请输入已配置的 SSH 主机别名或 user@host' }
    if ($SshTarget -notmatch '^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$') { throw 'SSH 主机格式无效。' }
    if (-not $WebUrl) { $WebUrl = Read-Host '请输入 Image Web 的访问地址' }
    $uri = [uri]$WebUrl
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -notin 'http','https' -or $uri.UserInfo) { throw '请输入有效的 HTTP 或 HTTPS 地址。' }
    $output = & ssh.exe -o BatchMode=yes -o ConnectTimeout=12 -o StrictHostKeyChecking=yes $SshTarget 'cat /srv/image-web/server/data/config/local_api.json'
    if ($LASTEXITCODE -ne 0) { throw 'SSH 连接失败，请检查主机别名和密钥配置。' }
    $config = ($output -join "`n") | ConvertFrom-Json
    if (-not $config.api_key) { throw '服务器尚未生成访问密钥。' }
    Set-Clipboard -Value ([string]$config.api_key)
    Start-Process $uri.AbsoluteUri
    Write-Host '首次访问密钥已复制到剪贴板。请在网页登录框粘贴，登录后设置自己的访问密码。'
    Write-Host '以后可以直接打开网页并使用你设置的密码，无需再次运行此工具。'
} catch {
    Write-Host ('无法打开网页端：' + $_.Exception.Message)
}
Read-Host '按 Enter 关闭窗口' | Out-Null
