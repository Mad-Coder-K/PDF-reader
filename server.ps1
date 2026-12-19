param(
    [int]$Port = 38765,
    [int]$PortTries = 40,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'

$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }
$Root = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
$RootPrefix = $Root + '\'

$mime = @{
    '.html'  = 'text/html; charset=utf-8'
    '.htm'   = 'text/html; charset=utf-8'
    '.css'   = 'text/css; charset=utf-8'
    '.js'    = 'text/javascript; charset=utf-8'
    '.mjs'   = 'text/javascript; charset=utf-8'
    '.map'   = 'application/json; charset=utf-8'
    '.json'  = 'application/json; charset=utf-8'
    '.txt'   = 'text/plain; charset=utf-8'
    '.md'    = 'text/plain; charset=utf-8'
    '.pdf'   = 'application/pdf'
    '.png'   = 'image/png'
    '.jpg'   = 'image/jpeg'
    '.jpeg'  = 'image/jpeg'
    '.gif'   = 'image/gif'
    '.svg'   = 'image/svg+xml'
    '.ico'   = 'image/x-icon'
    '.woff'  = 'font/woff'
    '.woff2' = 'font/woff2'
    '.ttf'   = 'font/ttf'
    '.otf'   = 'font/otf'
    '.wasm'  = 'application/wasm'
    '.ftl'   = 'text/plain; charset=utf-8'
    '.webp'  = 'image/webp'
}

function Send-Bytes {
    param(
        [System.IO.Stream]$Stream,
        [int]$Code,
        [string]$Reason,
        [string]$ContentType,
        [byte[]]$Body,
        [bool]$HeadOnly
    )

    $head = "HTTP/1.1 $Code $Reason`r`n" +
            "Content-Type: $ContentType`r`n" +
            "Content-Length: $($Body.Length)`r`n" +
            "Cache-Control: no-store`r`n" +
            "X-Content-Type-Options: nosniff`r`n" +
            "Connection: close`r`n`r`n"
    $headBytes = [System.Text.Encoding]::ASCII.GetBytes($head)
    $Stream.Write($headBytes, 0, $headBytes.Length)
    if (-not $HeadOnly -and $Body.Length -gt 0) {
        $Stream.Write($Body, 0, $Body.Length)
    }
    $Stream.Flush()
}

function Send-Text {
    param(
        [System.IO.Stream]$Stream,
        [int]$Code,
        [string]$Reason,
        [string]$Text,
        [bool]$HeadOnly
    )

    $body = [System.Text.Encoding]::UTF8.GetBytes($Text)
    Send-Bytes -Stream $Stream -Code $Code -Reason $Reason -ContentType 'text/plain; charset=utf-8' -Body $body -HeadOnly $HeadOnly
}

function Get-ListingHtml {
    param(
        [string]$DirPath,
        [string]$UrlPath
    )

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">')
    [void]$sb.Append('<title>文件列表 - PDF 划词阅读器</title>')
    [void]$sb.Append('<style>')
    [void]$sb.Append('body{font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif;margin:36px auto;max-width:860px;padding:0 20px;color:#222}')
    [void]$sb.Append('h1{font-size:20px;margin:0 0 6px}.sub{color:#666;margin:0 0 22px}')
    [void]$sb.Append('li{margin:4px 0}a{color:#1a63c9;text-decoration:none}a:hover{text-decoration:underline}')
    [void]$sb.Append('.hint{color:#777;font-size:13px;margin-top:30px;line-height:1.6}')
    [void]$sb.Append('</style></head><body>')

    if ($UrlPath -eq '/') {
        [void]$sb.Append('<h1>PDF 划词阅读器</h1>')
        [void]$sb.Append('<p class="sub"><a href="/viewer/web/viewer.html">打开 PDF 阅读器 →</a></p>')
    } else {
        [void]$sb.Append('<h1>' + [System.Net.WebUtility]::HtmlEncode($UrlPath) + '</h1>')
        [void]$sb.Append('<p class="sub"><a href="/">← 返回根目录</a></p>')
    }

    [void]$sb.Append('<ul>')

    if ($UrlPath -ne '/') {
        $trim = $UrlPath.TrimEnd('/')
        $idx = $trim.LastIndexOf('/')
        if ($idx -le 0) { $parent = '/' } else { $parent = $trim.Substring(0, $idx) + '/' }
        [void]$sb.Append('<li><a href="' + [System.Net.WebUtility]::HtmlEncode($parent) + '">../</a></li>')
    }

    $items = @(Get-ChildItem -LiteralPath $DirPath -Force | Sort-Object @{Expression = { $_.PSIsContainer }; Descending = $true}, Name)
    $base = $UrlPath.TrimEnd('/')
    foreach ($item in $items) {
        $name = $item.Name
        if ($item.PSIsContainer) {
            $href = $base + '/' + [Uri]::EscapeDataString($name) + '/'
            $label = $name + '/'
            [void]$sb.Append('<li><a href="' + [System.Net.WebUtility]::HtmlEncode($href) + '">' + [System.Net.WebUtility]::HtmlEncode($label) + '</a></li>')
        } else {
            $href = $base + '/' + [Uri]::EscapeDataString($name)
            $size = $item.Length
            if ($size -ge 1048576) { $sizeText = ('{0:N1} MB' -f ($size / 1048576)) }
            elseif ($size -ge 1024) { $sizeText = ('{0:N0} KB' -f ($size / 1024)) }
            else { $sizeText = "$size B" }
            [void]$sb.Append('<li><a href="' + [System.Net.WebUtility]::HtmlEncode($href) + '">' + [System.Net.WebUtility]::HtmlEncode($name) + '</a> <span style="color:#999;font-size:12px">' + $sizeText + '</span></li>')
        }
    }

    [void]$sb.Append('</ul>')
    [void]$sb.Append('<p class="hint">这个列表用于查看文件夹里的 txt / md / html 文件（点开即可划词）。<br>')
    [void]$sb.Append('PDF 请点上面的“打开 PDF 阅读器”，在阅读器里用“打开文件”或直接拖进页面。</p>')
    [void]$sb.Append('</body></html>')
    return $sb.ToString()
}

$preferredPort = $Port
$listener = $null
for ($offset = 0; $offset -lt $PortTries; $offset++) {
    $tryPort = $Port + $offset
    if ($tryPort -gt 65535) { break }
    $candidate = $null
    try {
        $candidate = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $tryPort)
        $candidate.Start()
        $listener = $candidate
        $Port = $tryPort
        break
    } catch {
        if ($candidate) { try { $candidate.Stop() } catch { } }
    }
}
if (-not $listener) {
    Write-Host ""
    Write-Host "  [ERROR] No free port could be found (tried $preferredPort to $($preferredPort + $PortTries - 1))."
    Write-Host "          Close other programs and try again."
    Write-Host ""
    exit 1
}

$viewerUrl = "http://127.0.0.1:$Port/viewer/web/viewer.html"

Write-Host ""
Write-Host "  ============================================================"
Write-Host "   PDF reader for Online Dictionary Helper"
Write-Host ""
if ($Port -ne $preferredPort) {
    Write-Host "   NOTE: port $preferredPort was busy, using port $Port instead."
    Write-Host "         (Reading history is stored per port, so this session"
    Write-Host "          may start with an empty recent-files list.)"
    Write-Host ""
}
Write-Host "   PDF viewer : $viewerUrl"
Write-Host "   Text files : http://127.0.0.1:$Port/"
Write-Host ""
Write-Host "   * Keep THIS window open while reading."
Write-Host "   * Close this window to stop the local server."
Write-Host "  ============================================================"
Write-Host ""

if (-not $NoBrowser) {
    $chrome = $null
    $candidates = @(
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            $chrome = $candidate
            break
        }
    }
    try {
        if ($chrome) {
            Start-Process -FilePath $chrome -ArgumentList @($viewerUrl) | Out-Null
        } else {
            Start-Process $viewerUrl | Out-Null
        }
    } catch {
        Write-Host "  Could not open the browser automatically. Open this address by hand:"
        Write-Host "  $viewerUrl"
        Write-Host ""
    }
}

while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
        $client.NoDelay = $true
        $client.ReceiveTimeout = 5000
        $client.SendTimeout = 20000
        $stream = $client.GetStream()
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::ASCII, $false, 8192, $true)
        $requestLine = $reader.ReadLine()
        if ([string]::IsNullOrWhiteSpace($requestLine)) { continue }
        while ($true) {
            $line = $reader.ReadLine()
            if ([string]::IsNullOrEmpty($line)) { break }
        }

        $parts = $requestLine.Split(' ')
        if ($parts.Length -lt 2) { continue }
        $method = $parts[0].ToUpperInvariant()
        $target = $parts[1]
        $headOnly = ($method -eq 'HEAD')
        if ($method -ne 'GET' -and -not $headOnly) {
            Send-Text -Stream $stream -Code 405 -Reason 'Method Not Allowed' -Text 'Method Not Allowed' -HeadOnly $headOnly
            continue
        }

        $q = $target.IndexOf('?')
        if ($q -ge 0) { $target = $target.Substring(0, $q) }
        $hash = $target.IndexOf('#')
        if ($hash -ge 0) { $target = $target.Substring(0, $hash) }
        if ($target.StartsWith('http://') -or $target.StartsWith('https://')) {
            try { $target = ([Uri]$target).AbsolutePath } catch { }
        }
        try { $decoded = [Uri]::UnescapeDataString($target) } catch { $decoded = $target }
        $decoded = $decoded.Replace('\', '/')
        $decoded = [regex]::Replace($decoded, '/+', '/')
        if ([string]::IsNullOrEmpty($decoded)) { $decoded = '/' }
        if (-not $decoded.StartsWith('/')) { $decoded = '/' + $decoded }
        if ($decoded.IndexOf([char]0) -ge 0) {
            Send-Text -Stream $stream -Code 400 -Reason 'Bad Request' -Text 'Bad Request' -HeadOnly $headOnly
            continue
        }

        $rel = $decoded.TrimStart('/').Replace('/', '\')
        if ($rel) {
            $full = [System.IO.Path]::GetFullPath((Join-Path $Root $rel))
        } else {
            $full = $Root
        }
        if (-not ($full.Equals($Root, [System.StringComparison]::OrdinalIgnoreCase) -or $full.StartsWith($RootPrefix, [System.StringComparison]::OrdinalIgnoreCase))) {
            Send-Text -Stream $stream -Code 403 -Reason 'Forbidden' -Text 'Forbidden' -HeadOnly $headOnly
            continue
        }

        if (-not (Test-Path -LiteralPath $full)) {
            Send-Text -Stream $stream -Code 404 -Reason 'Not Found' -Text ("404 Not Found: " + $decoded) -HeadOnly $headOnly
            continue
        }

        if (Test-Path -LiteralPath $full -PathType Container) {
            $html = Get-ListingHtml -DirPath $full -UrlPath $decoded
            $body = [System.Text.Encoding]::UTF8.GetBytes($html)
            Send-Bytes -Stream $stream -Code 200 -Reason 'OK' -ContentType 'text/html; charset=utf-8' -Body $body -HeadOnly $headOnly
            continue
        }

        $ext = [System.IO.Path]::GetExtension($full).ToLowerInvariant()
        $contentType = $mime[$ext]
        if (-not $contentType) { $contentType = 'application/octet-stream' }
        $bytes = [System.IO.File]::ReadAllBytes($full)
        Send-Bytes -Stream $stream -Code 200 -Reason 'OK' -ContentType $contentType -Body $bytes -HeadOnly $headOnly
    } catch {
        # Client went away or the request was malformed; just close the socket.
    } finally {
        if ($client) { $client.Close() }
    }
}
