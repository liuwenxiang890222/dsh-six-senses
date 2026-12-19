param(
    [int]$Seconds = 8,
    [string]$Culture = 'zh-CN',
    [Parameter(Mandatory = $true)][string]$OutFile
)

$engine = $null
$segments = New-Object System.Collections.ArrayList
$errorText = $null
try {
    Add-Type -AssemblyName System.Speech
    $cultureInfo = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($cultureInfo)
    $engine.SetInputToDefaultAudioDevice()
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))

    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $remaining = ($deadline - (Get-Date)).TotalSeconds
        if ($remaining -le 0.2) { break }
        $slice = [TimeSpan]::FromSeconds([Math]::Min(3.0, $remaining))
        $result = $null
        try { $result = $engine.Recognize($slice) } catch { break }
        if ($result -and $result.Text) { [void]$segments.Add($result.Text) }
    }
}
catch {
    $errorText = $_.Exception.Message
}
finally {
    if ($engine) { try { $engine.Dispose() } catch { } }
}

$payload = [ordered]@{
    ok       = ($null -eq $errorText)
    error    = $errorText
    seconds  = $Seconds
    culture  = $Culture
    segments = @($segments)
    text     = (@($segments) -join '')
}
$json = $payload | ConvertTo-Json -Depth 4 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
