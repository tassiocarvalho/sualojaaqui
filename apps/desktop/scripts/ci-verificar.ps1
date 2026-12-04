# Abre o app instalado em modo de verificação (sem janela) com uma pasta de dados própria e devolve o
# caminho do relatório (ver apps/desktop/src/smoke.mjs). Usado pelo job "windows" do CI; também roda
# num computador de testes, sem tocar na pasta de dados de uma loja de verdade:
#
#   . apps/desktop/scripts/ci-verificar.ps1
#   $env:APP_EXE = 'C:\caminho\VL Estoque.exe'
#   Invoke-Verificacao -Name 'limpa' -TempRoot $env:TEMP
#
# -Root: pasta que faz as vezes do %LOCALAPPDATA% (os dados ficam em <Root>\VLEstoque).

function Invoke-Verificacao {
  param(
    [Parameter(Mandatory)] [string] $Name,
    [string] $Root,
    [string] $Exe = $env:APP_EXE,
    [string] $TempRoot = $(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }),
    [int] $TimeoutMinutes = 10
  )
  if (-not $Exe -or -not (Test-Path $Exe)) { throw "Executável do app não encontrado: '$Exe'" }
  if (-not $Root) { $Root = Join-Path $TempRoot $Name }
  New-Item -ItemType Directory -Force (Join-Path $Root 'Roaming') | Out-Null
  $report = Join-Path $TempRoot "verificacao-$Name.json"
  Remove-Item $report -ErrorAction SilentlyContinue

  # A pasta de dados do app vem do %LOCALAPPDATA%; o perfil do Electron, do %APPDATA%.
  $saved = @{ LOCALAPPDATA = $env:LOCALAPPDATA; APPDATA = $env:APPDATA }
  $env:LOCALAPPDATA = $Root
  $env:APPDATA = Join-Path $Root 'Roaming'
  try {
    $app = Start-Process -FilePath $Exe -ArgumentList '--smoke-test', "--smoke-report=$report" -PassThru
    $null = $app.Handle # sem abrir o handle logo, o PowerShell perde o código de saída
    if (-not $app.WaitForExit($TimeoutMinutes * 60 * 1000)) {
      $app.Kill()
      throw "A verificação '$Name' não terminou em $TimeoutMinutes minutos"
    }
    $code = $app.ExitCode
  } finally {
    $env:LOCALAPPDATA = $saved.LOCALAPPDATA
    $env:APPDATA = $saved.APPDATA
  }

  $log = Join-Path $Root 'VLEstoque\logs\app.log'
  if (-not (Test-Path $report)) {
    if (Test-Path $log) { Get-Content $log -Tail 80 | Write-Host }
    throw "A verificação '$Name' não gravou o relatório (código de saída $code)"
  }
  Write-Host "Verificação '$Name' (código de saída $code):"
  Get-Content $report | Write-Host
  if ($code -ne 0 -and (Test-Path $log)) { Get-Content $log -Tail 80 | Write-Host }
  return $report
}
