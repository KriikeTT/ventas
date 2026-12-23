<#
  Genera ventas\index.html (formulario) y ventas\admin.html (panel) con la lista de MODELOS.xlsx.
  Uso:  powershell -ExecutionPolicy Bypass -File construir.ps1 [-Modelos "ruta\MODELOS.xlsx"]
  Cada vez que cambies MODELOS.xlsx, vuelve a ejecutarlo y publica (git commit + push).
#>
param(
  [string]$Modelos = "$env:USERPROFILE\OneDrive\Escritorio\MODELOS.xlsx",
  [string]$Api = "https://ventas-luxury.marlon-pariona.workers.dev"
)
$ErrorActionPreference = "Stop"
$aqui = Split-Path -Parent $MyInvocation.MyCommand.Path

function Read-Hoja([string]$xlsx) {
  $tmp = Join-Path $env:TEMP ("xl_" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory $tmp | Out-Null
  try {
    Copy-Item $xlsx "$tmp\libro.zip"
    Expand-Archive "$tmp\libro.zip" "$tmp\x"
    $ss = @()
    $ssPath = "$tmp\x\xl\sharedStrings.xml"
    if (Test-Path $ssPath) {
      [xml]$s = [IO.File]::ReadAllText($ssPath, [Text.Encoding]::UTF8)
      foreach ($si in $s.sst.si) { $ss += ($si.SelectNodes(".//*[local-name()='t']") | ForEach-Object { $_.InnerText }) -join "" }
    }
    [xml]$x = [IO.File]::ReadAllText("$tmp\x\xl\worksheets\sheet1.xml", [Text.Encoding]::UTF8)
    $celdas = @{}
    foreach ($row in $x.worksheet.sheetData.row) {
      foreach ($c in $row.c) {
        if ($null -eq $c.v -and $null -eq $c.is) { continue }
        $v = if ($c.t -eq "s") { $ss[[int]$c.v] } elseif ($c.t -eq "inlineStr") { $c.is.InnerText } else { [string]$c.v }
        $celdas[$c.r] = $v
      }
    }
    return $celdas
  } finally { Remove-Item -Recurse -Force $tmp }
}
function J([string]$s) {
  if ($null -eq $s) { $s = "" }
  $s = ($s -replace '\s+', ' ').Trim()
  return '"' + ($s -replace '\\', '\\' -replace '"', '\"') + '"'
}

$m = Read-Hoja $Modelos
$mods = New-Object System.Collections.Generic.List[string]
$ultimo = 0
foreach ($k in $m.Keys) { if ($k -match '^[A-Z]+(\d+)$' -and [int]$Matches[1] -gt $ultimo) { $ultimo = [int]$Matches[1] } }
# Columnas por el nombre del encabezado (VEHICULO, FILAS, MODELO, AÑO, PRECIO): siguen funcionando si se mueven o se borran columnas
$col = @{}; $fila0 = 0
for ($r = 1; $r -le [Math]::Min(15, $ultimo) -and -not $fila0; $r++) {
  foreach ($k in @($m.Keys | Where-Object { $_ -match "^([A-Z]+)$r$" })) {
    $t = ([string]$m[$k]).Normalize([Text.NormalizationForm]::FormD) -replace '\p{Mn}', '' -replace '\s+', ' '
    $t = $t.Trim().ToUpper(); $letra = $k -replace '\d', ''
    if ($t -match '^VEHICULO') { $col.veh = $letra } elseif ($t -match '^FILAS?$') { $col.fil = $letra } elseif ($t -match '^(MODELO|CODIGO)') { $col.cod = $letra }
    elseif ($t -match '^A.?O') { $col.anio = $letra } elseif ($t -match '^(PRECIO|ESTADO)') { $col.est = $letra }
  }
  if ($col.veh) { $fila0 = $r }
}
$faltan = @('veh', 'fil', 'cod', 'anio', 'est') | Where-Object { -not $col[$_] }
if ($faltan) { throw "MODELOS.xlsx: no encuentro los encabezados VEHICULO, FILAS, MODELO, AÑO y PRECIO (faltan: $($faltan -join ', '))." }
for ($r = $fila0 + 1; $r -le $ultimo; $r++) {
  $veh = $m["$($col.veh)$r"]; if (-not $veh) { continue }
  $fil = [string]$m["$($col.fil)$r"]; $cod = [string]$m["$($col.cod)$r"]; $anio = [string]$m["$($col.anio)$r"]; $est = [string]$m["$($col.est)$r"]
  if ($fil -notmatch '^(2F|3F)$' -and $cod -notmatch '^CM-' -and $veh -notmatch 'CORRE\s*LLUVIA|PISADERA|PORTA\s*PLACA|COBERTOR|TAPA\s*SOL|AMBIENTADOR') { continue }   # pisos, correlluvias, pisaderas, portaplacas, cobertores, tapasoles y ambientadores
  $pre = ""   # columna PRECIO: precio de venta (correlluvias, pisaderas) o estado (AGOTADO, PRE-VENTA)
  if ($est -match '^[\d.,\s]+$') { $pre = ($est -replace ',', '.').Trim(); $est = "" }
  $mods.Add("[" + (J $veh) + "," + (J $fil) + "," + (J $cod) + "," + (J $anio) + "," + (J $est) + "," + (J $pre) + "]")
}
$fecha = (Get-Date).ToString("dd/MM/yyyy HH:mm")
$datos = "{`"fecha`":" + (J $fecha) + ",`"modelos`":[" + ($mods -join ",") + "]}"
# Marcas y modelos del mercado peruano (mini formulario "Registro de preventa nueva")
$marcas = @([IO.File]::ReadAllLines("$aqui\marcas-peru.txt", [Text.Encoding]::UTF8) | Where-Object { $_ -match '^[^#:]+:\s*\S' } | ForEach-Object {
  $p = $_.Split(":", 2); "[" + (J $p[0]) + ",[" + (($p[1].Split(",") | ForEach-Object { J $_ }) -join ",") + "]]" })
$marcasJs = "[" + ($marcas -join ",") + "]"
$logo = [IO.File]::ReadAllText("$aqui\..\shalom-form\img-logo.txt", [Text.Encoding]::UTF8).Trim()

# Lista de modelos y precios que el Worker lee para no aceptar precios menores al original
[IO.File]::WriteAllText("$aqui\catalogo.json", $datos, (New-Object Text.UTF8Encoding($false)))

foreach ($p in @(@("plantilla.html", "index.html"), @("plantilla-admin.html", "admin.html"))) {
  $html = [IO.File]::ReadAllText("$aqui\$($p[0])", [Text.Encoding]::UTF8).Replace("__DATOS__", $datos).Replace("__MARCAS__", $marcasJs).Replace("__LOGO__", $logo).Replace("__API__", $Api)
  [IO.File]::WriteAllText("$aqui\$($p[1])", $html, (New-Object Text.UTF8Encoding($false)))
}
Write-Output ("Listo: {0} modelos -> index.html y admin.html ({1})" -f $mods.Count, $fecha)
