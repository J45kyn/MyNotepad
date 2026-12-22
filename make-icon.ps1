# Draws the app icon: a sheet with text lines on a blue glass tile. Writes icons\icon.png and icons\icon.ico.
Add-Type -AssemblyName System.Drawing
function New-Tile([int]$n) {
  $b = New-Object Drawing.Bitmap $n, $n
  $g = [Drawing.Graphics]::FromImage($b); $g.SmoothingMode = 'AntiAlias'
  $u = $n / 64.0
  $round = { param($x, $y, $w, $h, $r) $p = New-Object Drawing.Drawing2D.GraphicsPath; $d = 2 * $r
    $p.AddArc($x, $y, $d, $d, 180, 90); $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90); $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90); $p.CloseFigure(); $p }
  $tile = & $round (2*$u) (2*$u) (60*$u) (60*$u) (15*$u)
  $fill = New-Object Drawing.Drawing2D.LinearGradientBrush (New-Object Drawing.PointF 0, 0), (New-Object Drawing.PointF $n, $n), ([Drawing.Color]::FromArgb(255, 108, 182, 255)), ([Drawing.Color]::FromArgb(255, 60, 70, 190))
  $g.FillPath($fill, $tile)
  $sheet = & $round (16*$u) (12*$u) (32*$u) (40*$u) (5*$u)
  $g.FillPath((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(240, 255, 255, 255))), $sheet)
  $pen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 60, 80, 180)), ([single](3.4*$u)); $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
  foreach ($l in @(22, 40), @(30, 36), @(38, 41)) { $g.DrawLine($pen, [single](23*$u), [single]($l[0]*$u), [single]($l[1]*$u), [single]($l[0]*$u)) }
  $g.Dispose(); $b
}
$dir = "$PSScriptRoot\src-tauri\icons"
(New-Tile 256).Save("$dir\icon.png", [Drawing.Imaging.ImageFormat]::Png)
$images = foreach ($n in 16, 24, 32, 48, 256) { $m = New-Object IO.MemoryStream; (New-Tile $n).Save($m, [Drawing.Imaging.ImageFormat]::Png); , @($n, $m.ToArray()) }
$f = New-Object IO.BinaryWriter ([IO.File]::Create("$dir\icon.ico"))
$f.Write([uint16]0); $f.Write([uint16]1); $f.Write([uint16]$images.Count)
$at = 6 + 16 * $images.Count
foreach ($i in $images) {
  $f.Write([byte]($i[0] % 256)); $f.Write([byte]($i[0] % 256)); $f.Write([byte]0); $f.Write([byte]0)
  $f.Write([uint16]1); $f.Write([uint16]32); $f.Write([uint32]$i[1].Length); $f.Write([uint32]$at); $at += $i[1].Length
}
foreach ($i in $images) { $f.Write([byte[]]$i[1]) }
$f.Close()
