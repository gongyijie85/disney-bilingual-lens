# build.ps1 — 一键打包 Chrome/Edge 与 Firefox 安装包到 dist\
# 用法：在仓库根目录运行  powershell -ExecutionPolicy Bypass -File .\build.ps1
# 注意：本文件必须保存为 UTF-8 with BOM（PowerShell 5.1 才能正确解析中文注释）
# 产物：
#   dist\disney-bilingual-lens-<版本>-chromium.zip   Chrome / Edge / Brave / Opera（解压后加载已解压扩展）
#   dist\disney-bilingual-lens-<版本>-firefox.xpi    Firefox 132+（about:debugging 临时载入）
$ErrorActionPreference = "Stop"

# 版本号统一取自 manifest.json，避免多处硬编码漂移
# PowerShell 5.1 默认按 ANSI 读文件，UTF-8 的中文 manifest 必须显式指定编码
$version = (Get-Content manifest.json -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $version) { throw "manifest.json 解析失败：未取到 version" }

# 进入安装包的文件清单（manifest 各自单独复制）
$payload = @("src", "popup", "icons", "LICENSE", "README.md", "THIRD-PARTY-NOTICES.md", "licenses")

# 清理并重建 staging 目录
Remove-Item -Recurse -Force dist -ErrorAction SilentlyContinue
New-Item -ItemType Directory dist\chrome, dist\firefox | Out-Null

# Chromium 包：manifest.json 原样
foreach ($item in $payload) { Copy-Item -Recurse $item dist\chrome\ }
Copy-Item manifest.json dist\chrome\manifest.json

# Firefox 包：换用 firefox-manifest.json（事件页 background + gecko 配置）
foreach ($item in $payload) { Copy-Item -Recurse $item dist\firefox\ }
Copy-Item firefox-manifest.json dist\firefox\manifest.json

# 压缩：-Path dist\chrome\* 保证文件位于 zip 根目录（加载已解压扩展的必要结构）
Compress-Archive -Path dist\chrome\* -DestinationPath "dist\disney-bilingual-lens-$version-chromium.zip" -Force
Compress-Archive -Path dist\firefox\* -DestinationPath "dist\disney-bilingual-lens-$version-firefox.zip" -Force
# xpi 本质就是 zip，Firefox 临时载入接受该后缀
Move-Item "dist\disney-bilingual-lens-$version-firefox.zip" "dist\disney-bilingual-lens-$version-firefox.xpi" -Force

# 清掉 staging 目录，dist 只留最终产物
Remove-Item -Recurse -Force dist\chrome, dist\firefox

Write-Host "Build OK (v$version):"
Get-ChildItem dist | ForEach-Object { Write-Host ("  " + $_.Name) }
