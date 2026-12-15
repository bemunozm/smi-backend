import { buildShiftExitReportSentTemplate } from './notifications.constants';

describe('buildShiftExitReportSentTemplate', () => {
  const EVENT = {
    reportId: 'r1',
    shiftId: 's1',
    fileKey: 'k',
    fileName: 'f.pdf',
    cardCount: 3,
    supervisorName: 'Johan Ibaceta',
    shiftDate: '2026-12-09',
    shiftType: 'NOCTURNO',
  };

  it('reporte nuevo: texto de envío', () => {
    const t = buildShiftExitReportSentTemplate(EVENT);
    expect(t.titulo).toBe('Reporte de salida de turno — Johan Ibaceta');
    expect(t.cuerpo).toContain('envió el reporte de salida');
  });

  it('reporte actualizado: título «actualizado» con fecha corta, turno y equipos', () => {
    const t = buildShiftExitReportSentTemplate({ ...EVENT, updated: true });
    expect(t.titulo).toBe(
      'Reporte de salida actualizado: Johan Ibaceta · 09-dic Nocturno · 3 equipos',
    );
    expect(t.cuerpo).toContain('actualizó el reporte de salida');
  });

  it('singulariza «1 equipo»', () => {
    const t = buildShiftExitReportSentTemplate({
      ...EVENT,
      cardCount: 1,
      shiftType: 'DIURNO',
      updated: true,
    });
    expect(t.titulo).toBe(
      'Reporte de salida actualizado: Johan Ibaceta · 09-dic Diurno · 1 equipo',
    );
  });
});
