# 六识 · 下载溯之音的 FS2 官方预训练模型（466MB，不随 git 入库）。
# 用法（在仓库根）：powershell -ExecutionPolicy Bypass -File voice\fetch_models.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$fs2dir = Join-Path $here 'models\paddlespeech\fs2'
$target = Join-Path $fs2dir 'fastspeech2_nosil_baker_ckpt_0.4'
$ckpt = Join-Path $target 'snapshot_iter_76000.pdz'

if (Test-Path $ckpt) {
    Write-Host "[已存在] $ckpt — 跳过下载。"
    exit 0
}

$url = 'https://paddlespeech.bj.bcebos.com/Parakeet/released_models/fastspeech2/fastspeech2_nosil_baker_ckpt_0.4.zip'
$zip = Join-Path $env:TEMP 'fastspeech2_nosil_baker_ckpt_0.4.zip'
New-Item -ItemType Directory -Force -Path $fs2dir | Out-Null
Write-Host "下载官方 FS2 模型： $url"
Invoke-WebRequest -Uri $url -OutFile $zip
$len = (Get-Item $zip).Length
if ($len -lt 100MB) { throw "下载文件太小（$len 字节），可能不是模型：$zip" }
Expand-Archive -Path $zip -DestinationPath $fs2dir -Force
if (-not (Test-Path $ckpt)) { throw "解压后没找到 $ckpt。请检查 zip 的顶层目录是否为 fastspeech2_nosil_baker_ckpt_0.4。" }
Write-Host "[完成] $ckpt"
