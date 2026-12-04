import type ExcelJS from 'exceljs';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import type { PaletCombinationAggregate } from './paletRules';

export async function buildPaletExcelWorkbook(
  rows: PaletCombinationAggregate[],
  metadata?: {
    title?: string;
    filterLabel?: string;
  }
): Promise<ExcelJS.Workbook> {
  const ExcelJSModule = await import('exceljs');
  const ExcelJSCtor = (ExcelJSModule as unknown as { default?: typeof ExcelJS; Workbook?: typeof ExcelJS.Workbook }).default || (ExcelJSModule as unknown as typeof ExcelJS);
  const workbook = new ExcelJSCtor.Workbook();
  workbook.creator = 'Sistema PALETS';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Control de Palets', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  // Encabezados exactos requeridos
  sheet.columns = [
    { header: 'Combinación', key: 'combination', width: 16 },
    { header: 'Veces Vendida', key: 'timesSold', width: 16 },
    { header: 'Cantidad', key: 'totalQuantity', width: 14 },
    { header: 'Total en Dólares', key: 'totalDollars', width: 20 },
    { header: 'Fecha', key: 'date', width: 15 },
    { header: 'Sorteo', key: 'drawName', width: 26 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF17233D' },
  };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
  headerRow.height = 24;

  // Ordenar de mayor a menor cantidad vendida antes de escribir
  const sorted = [...rows].sort((a, b) => {
    if (b.totalQuantity !== a.totalQuantity) return b.totalQuantity - a.totalQuantity;
    if (b.timesSold !== a.timesSold) return b.timesSold - a.timesSold;
    return b.date.localeCompare(a.date);
  });

  sorted.forEach((item) => {
    const addedRow = sheet.addRow({
      combination: item.combination,
      timesSold: item.timesSold,
      totalQuantity: item.totalQuantity,
      totalDollars: Number(item.totalDollars.toFixed(2)),
      date: item.date,
      drawName: item.drawName,
    });

    // Formato monetario en columna Total en Dólares
    const totalCell = addedRow.getCell(4);
    totalCell.numFmt = '$#,##0.00';
    totalCell.alignment = { horizontal: 'right', vertical: 'middle' };

    addedRow.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
    addedRow.getCell(3).alignment = { horizontal: 'center', vertical: 'middle' };
    addedRow.getCell(5).alignment = { horizontal: 'center', vertical: 'middle' };

    // Resaltar en amarillo ÚNICAMENTE la celda de la combinación cuando alcance 2+ unidades o 2+ tickets válidos
    const comboCell = addedRow.getCell(1);
    comboCell.alignment = { horizontal: 'center', vertical: 'middle' };
    if (item.totalQuantity >= 2 || item.timesSold >= 2) {
      comboCell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFFEF08A' }, // Amarillo claro legible
      };
      comboCell.font = { bold: true, color: { argb: 'FF713F12' } };
    } else {
      comboCell.font = { bold: true, color: { argb: 'FF0F172A' } };
    }
  });

  // Auto-filtro en todas las columnas de datos
  const lastRow = Math.max(1, sorted.length + 1);
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: lastRow, column: 6 },
  };

  // Segunda pestaña informativa de totales reales (si aplica)
  const summarySheet = workbook.addWorksheet('Resumen');
  summarySheet.columns = [
    { header: 'Indicador', key: 'label', width: 34 },
    { header: 'Valor', key: 'value', width: 28 },
  ];
  summarySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  summarySheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF17233D' },
  };

  const totalSalesCount = sorted.reduce((s, r) => s + r.timesSold, 0);
  const totalUnits = sorted.reduce((s, r) => s + r.totalQuantity, 0);
  const totalMoney = sorted.reduce((s, r) => s + r.totalDollars, 0);
  const highlightedCount = sorted.filter((r) => r.timesSold >= 2).length;

  summarySheet.addRow({ label: 'Módulo', value: metadata?.title || 'PALETS' });
  summarySheet.addRow({ label: 'Filtro aplicado', value: metadata?.filterLabel || 'Todos los registros' });
  summarySheet.addRow({ label: 'Combinaciones distintas', value: sorted.length });
  summarySheet.addRow({ label: 'Combinaciones con 2+ ventas (resaltadas)', value: highlightedCount });
  summarySheet.addRow({ label: 'Total ventas válidas', value: totalSalesCount });
  summarySheet.addRow({ label: 'Cantidad total de unidades', value: totalUnits });
  const totalRow = summarySheet.addRow({ label: 'Total recaudado', value: Number(totalMoney.toFixed(2)) });
  totalRow.getCell(2).numFmt = '$#,##0.00';
  totalRow.getCell(2).font = { bold: true };

  return workbook;
}

export async function downloadPaletExcel(
  rows: PaletCombinationAggregate[],
  filename: string,
  metadata?: { title?: string; filterLabel?: string }
): Promise<void> {
  const workbook = await buildPaletExcelWorkbook(rows, metadata);
  const buffer = await workbook.xlsx.writeBuffer();

  if (Capacitor.isNativePlatform()) {
    const bytes = new Uint8Array(buffer as ArrayBuffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binary);
    await Filesystem.writeFile({
      path: filename,
      data: base64,
      directory: Directory.Cache,
    });
    const uriRes = await Filesystem.getUri({
      path: filename,
      directory: Directory.Cache,
    });
    await Share.share({
      title: filename,
      text: 'Reporte Excel PALETS',
      files: [uriRes.uri],
      dialogTitle: 'Exportar Excel PALETS',
    });
    return;
  }

  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
