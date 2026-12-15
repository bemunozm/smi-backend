import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { DOMAIN_EVENTS } from '../common/events/domain-events';
import { PrismaService } from '../common/prisma/prisma.service';
import { buildSession, prismaError } from '../common/testing/fixtures';
import { ChangeLogService } from '../change-log/change-log.service';
import { StorageService } from '../storage/storage.service';
import { CreateShiftReportDto } from './dto/create-shift-report.dto';
import { ShiftReportsService } from './shift-reports.service';

jest.mock('./pdf/pdf-renderer', () => ({
  renderPdfBuffer: jest.fn(),
}));
import { renderPdfBuffer } from './pdf/pdf-renderer';

const mockedRenderPdfBuffer = renderPdfBuffer as jest.MockedFunction<
  typeof renderPdfBuffer
>;

// Espía la construcción del docDefinition (sin perder el resto del
// módulo, que `pdf-renderer` NO usa acá — mock sigue siendo la implementación
// REAL, solo envuelta para poder inspeccionar `supervisorName`).
jest.mock('./pdf/shift-report.pdf', () => {
  const actual = jest.requireActual<typeof import('./pdf/shift-report.pdf')>(
    './pdf/shift-report.pdf',
  );
  return {
    ...actual,
    buildShiftExitReportDocDefinition: jest.fn(
      actual.buildShiftExitReportDocDefinition,
    ),
  };
});
import { buildShiftExitReportDocDefinition } from './pdf/shift-report.pdf';

const mockedBuildShiftExitReportDocDefinition =
  buildShiftExitReportDocDefinition as jest.MockedFunction<
    typeof buildShiftExitReportDocDefinition
  >;

function iso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/** `shiftDate` relativo a "hoy" — mismo motivo que `iso()`, pero para
 * `assertShiftDateWithinWindow` (compara contra `new Date()` real). */
function todayShiftDate(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function baseDto(
  overrides: Partial<CreateShiftReportDto> = {},
): CreateShiftReportDto {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    shiftDate: todayShiftDate(),
    shiftType: 'DIURNO',
    cardIds: ['22222222-2222-4222-8222-222222222222'],
    requestedAt: iso(),
    ...overrides,
  };
}

describe('ShiftReportsService', () => {
  let service: ShiftReportsService;
  const prisma = {
    shiftExitReport: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
    shift: { findUnique: jest.fn() },
    registroHorometro: { findMany: jest.fn() },
    // `shift.supervisorId` es soft ref a `user.id`: el nombre se resuelve en lote.
    user: { findMany: jest.fn() },
    notification: { deleteMany: jest.fn() },
  };
  const storage = {
    putServerFile: jest.fn(),
    deleteBestEffort: jest.fn(),
    sign: jest.fn(),
    getObjectBuffer: jest.fn(),
  };
  const eventEmitter = { emit: jest.fn() };
  // Colas/fixtures de `findFirst` (ver beforeEach).
  let byId: Array<Record<string, unknown> | null> = [];
  let canonicalRow: Record<string, unknown> | null = null;
  const changeLog = { record: jest.fn() };

  const SHIFT = {
    id: 'shift_1',
    supervisorId: 'sup_1',
    date: new Date('2026-09-28T00:00:00.000Z'),
    type: 'DIURNO',
  };
  const CARD = {
    id: '22222222-2222-4222-8222-222222222222',
    equipoId: 'e1',
    operador: 'Pedro Pérez',
    valorInicial: 100,
    valorFinal: 108.5,
    fuelLiters: 40,
    observaciones: null,
    fecha: new Date('2026-09-28T12:00:00.000Z'),
    equipo: { internalCode: 'EX-001', type: 'Excavadora' },
  };

  const REPORT_ROW = {
    id: 'r1',
    shiftId: 'shift_1',
    fileKey: 'reports/shift-exit/2026/09/r1.pdf',
    fileName: 'reporte-salida-2026-09-28-diurno.pdf',
    cardCount: 1,
    requestedAt: new Date('2026-09-28T12:05:00.000Z'),
    createdAt: new Date('2026-09-28T12:05:01.000Z'),
    updatedAt: new Date('2026-09-28T12:05:01.000Z'),
    sendCount: 1,
    submissionIds: [] as string[],
    cardIds: [] as string[],
    createdById: 'sup_1',
    emailStatus: 'SENT',
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const mod = await Test.createTestingModule({
      providers: [
        ShiftReportsService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: ChangeLogService, useValue: changeLog },
      ],
    }).compile();
    service = mod.get(ShiftReportsService);

    prisma.shiftExitReport.findUnique.mockResolvedValue(null);
    prisma.$transaction.mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );
    prisma.$executeRaw.mockResolvedValue(1);
    // `findFirst` sirve a dos consultas: la de idempotencia (where.OR por id /
    // submissionIds) y la del reporte canónico del turno (where.shiftId).
    byId = [];
    canonicalRow = null;
    prisma.shiftExitReport.findFirst.mockImplementation(
      ({ where }: { where: { OR?: unknown } }) =>
        Promise.resolve(where.OR ? (byId.shift() ?? null) : canonicalRow),
    );
    prisma.shiftExitReport.update.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ ...REPORT_ROW, ...(canonicalRow ?? {}), ...data }),
    );
    prisma.shift.findUnique.mockResolvedValue(SHIFT);
    prisma.registroHorometro.findMany.mockResolvedValue([CARD]);
    mockedRenderPdfBuffer.mockResolvedValue(Buffer.from('%PDF-1.4'));
    storage.putServerFile.mockResolvedValue(
      'reports/shift-exit/2026/09/r1.pdf',
    );
    prisma.shiftExitReport.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) => ({
        createdAt: new Date('2026-09-28T20:00:00.000Z'),
        ...data,
      }),
    );
  });

  describe('list — registro de reportes para el administrador', () => {
    const fila = (id: string, supervisorId: string) => ({
      id,
      cardCount: 3,
      emailStatus: 'SENT',
      fileName: `reporte-${id}.pdf`,
      createdAt: new Date('2026-10-21T18:00:00.000Z'),
      updatedAt: new Date('2026-10-21T19:00:00.000Z'),
      sendCount: 2,
      shift: {
        date: new Date('2026-10-21T00:00:00.000Z'),
        type: 'DIURNO',
        supervisorId,
      },
    });

    it('lista cada reporte con la fecha/turno del shift y el supervisor resuelto en UN query', async () => {
      prisma.shiftExitReport.findMany.mockResolvedValue([
        fila('r2', 'u1'),
        fila('r1', 'u-borrado'),
      ]);
      prisma.user.findMany.mockResolvedValue([{ id: 'u1', name: 'Ana Soto' }]);

      const res = await service.list();

      expect(res).toEqual([
        {
          id: 'r2',
          shiftDate: '2026-10-21',
          shiftType: 'DIURNO',
          supervisor: 'Ana Soto',
          cardCount: 3,
          emailStatus: 'SENT',
          fileName: 'reporte-r2.pdf',
          createdAt: '2026-10-21T18:00:00.000Z',
          updatedAt: '2026-10-21T19:00:00.000Z',
          sendCount: 2,
        },
        expect.objectContaining({ id: 'r1', supervisor: null }),
      ]);
      expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('create', () => {
    it('solo entran los pesados del turno: las camionetas no van al reporte', async () => {
      await service.create(
        baseDto(),
        buildSession('sup_1', 'SUPERVISOR', 'Ana Soto'),
      );

      const [{ where }] = prisma.registroHorometro.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ];
      expect(where).toEqual({
        id: { in: baseDto().cardIds },
        shiftId: 'shift_1',
        equipo: { equipmentClass: 'HEAVY' },
      });
    });

    it('outcome: created en el primer envío, unchanged en replay idempotente', async () => {
      const first = await service.create(baseDto(), buildSession('sup_1'));
      expect(first.outcome).toBe('created');

      byId = [REPORT_ROW];
      const replay = await service.create(baseDto(), buildSession('sup_1'));
      expect(replay.outcome).toBe('unchanged');
    });

    it('submissionIds se acota a los últimos 50 ids al actualizar', async () => {
      const old = Array.from({ length: 50 }, (_, i) => `old-${i}`);
      canonicalRow = {
        ...REPORT_ROW,
        submissionIds: old,
        requestedAt: new Date('2026-09-28T11:00:00.000Z'),
      };
      prisma.registroHorometro.findMany
        .mockResolvedValueOnce([CARD])
        .mockResolvedValueOnce([]);

      await service.create(baseDto({ id: 'nuevo' }), buildSession('sup_1'));

      const [{ data }] = prisma.shiftExitReport.update.mock.calls[0] as [
        { data: { submissionIds: string[] } },
      ];
      expect(data.submissionIds).toHaveLength(50);
      expect(data.submissionIds[49]).toBe('nuevo');
      expect(data.submissionIds[0]).toBe('old-1');
    });

    it('el primer envío guarda cardIds con las tarjetas del PDF', async () => {
      await service.create(baseDto(), buildSession('sup_1'));

      const [{ data }] = prisma.shiftExitReport.create.mock.calls[0] as [
        { data: { cardIds: string[] } },
      ];
      expect(data.cardIds).toEqual([CARD.id]);
    });

    it('genera el PDF, sube al storage, crea la fila y emite el evento DESPUÉS del commit', async () => {
      const session = buildSession('sup_1', 'SUPERVISOR', 'Ana Soto');
      const dto = baseDto();

      const res = await service.create(dto, session);

      expect(mockedRenderPdfBuffer).toHaveBeenCalledTimes(1);
      expect(storage.putServerFile).toHaveBeenCalledWith(
        'shift-exit-report',
        expect.any(Buffer),
        expect.objectContaining({ id: dto.id }),
      );
      expect(prisma.shiftExitReport.create).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
        expect.objectContaining({
          shiftId: 'shift_1',
          cardCount: 1,
          supervisorName: 'Ana Soto',
        }),
      );
      expect(res.missingCardIds).toEqual([]);
      expect(res.cardCount).toBe(1);
      expect(res.fileName).toBe(
        `reporte-salida-${todayShiftDate()}-diurno.pdf`,
      );

      // Orden: el evento se emite DESPUÉS de que create() de Prisma resolvió.
      const createOrder =
        prisma.shiftExitReport.create.mock.invocationCallOrder[0];
      const emitOrder = eventEmitter.emit.mock.invocationCallOrder[0];
      expect(emitOrder).toBeGreaterThan(createOrder);
    });

    it('reintento idempotente (mismo id, mismo dueño): NO genera PDF ni emite evento', async () => {
      const session = buildSession('sup_1');
      byId = [REPORT_ROW];
      prisma.registroHorometro.findMany.mockResolvedValue([{ id: CARD.id }]);

      const res = await service.create(baseDto(), session);

      expect(mockedRenderPdfBuffer).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(prisma.shiftExitReport.create).not.toHaveBeenCalled();
      expect(res.id).toBe('r1');
      expect(res.sendCount).toBe(1);
      expect(res.missingCardIds).toEqual([]);
    });

    it('idempotencia por submissionIds: un id fusionado antes devuelve el reporte sin PDF ni evento', async () => {
      byId = [{ ...REPORT_ROW, submissionIds: [baseDto().id], sendCount: 2 }];
      prisma.registroHorometro.findMany.mockResolvedValue([{ id: CARD.id }]);

      const res = await service.create(baseDto(), buildSession('sup_1'));

      expect(prisma.shiftExitReport.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { id: baseDto().id },
              { submissionIds: { has: baseDto().id } },
            ],
          },
        }),
      );
      expect(res.id).toBe('r1');
      expect(res.sendCount).toBe(2);
      expect(mockedRenderPdfBuffer).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(prisma.shiftExitReport.update).not.toHaveBeenCalled();
    });

    it('id existente de OTRO usuario -> 409 ID_CONFLICT', async () => {
      byId = [{ ...REPORT_ROW, createdById: 'otro-supervisor' }];

      await expect(
        service.create(baseDto(), buildSession('sup_1')),
      ).rejects.toMatchObject({
        response: { code: 'ID_CONFLICT' },
      });
      expect(mockedRenderPdfBuffer).not.toHaveBeenCalled();
    });

    it('sin turno para (supervisor, fecha, tipo) -> 404 SHIFT_NOT_FOUND', async () => {
      prisma.shift.findUnique.mockResolvedValue(null);

      await expect(
        service.create(baseDto(), buildSession('sup_1')),
      ).rejects.toMatchObject({ response: { code: 'SHIFT_NOT_FOUND' } });
    });

    it('ninguna tarjeta encontrada -> 409 NO_CARDS', async () => {
      prisma.registroHorometro.findMany.mockResolvedValue([]);

      await expect(
        service.create(baseDto(), buildSession('sup_1')),
      ).rejects.toMatchObject({ response: { code: 'NO_CARDS' } });
      expect(mockedRenderPdfBuffer).not.toHaveBeenCalled();
    });

    it('robustez offline: genera el PDF con las tarjetas encontradas y devuelve missingCardIds con las que no', async () => {
      const dto = baseDto({
        cardIds: [CARD.id, '33333333-3333-4333-8333-333333333333'],
      });

      const res = await service.create(dto, buildSession('sup_1'));

      expect(mockedRenderPdfBuffer).toHaveBeenCalledTimes(1);
      expect(res.missingCardIds).toEqual([
        '33333333-3333-4333-8333-333333333333',
      ]);
      expect(res.cardCount).toBe(1);
    });

    it('P2002 al crear (carrera con el mismo id, mismo dueño): descarta el PDF nuevo y devuelve la fila existente', async () => {
      const session = buildSession('sup_1');
      prisma.shiftExitReport.create.mockRejectedValue(prismaError('P2002'));
      // 1ª: chequeo inicial (null); 2ª: dentro del lock (null); 3ª: tras el P2002.
      byId = [
        null,
        null,
        { ...REPORT_ROW, id: '11111111-1111-4111-8111-111111111111' },
      ];

      const res = await service.create(baseDto(), session);

      expect(storage.deleteBestEffort).toHaveBeenCalledWith(
        'reports/shift-exit/2026/09/r1.pdf',
      );
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(res).not.toHaveProperty('fileKey'); // nunca se expone en la respuesta
      expect(res.id).toBe('11111111-1111-4111-8111-111111111111');
    });

    it('P2002 al crear pero la fila ganadora es de OTRO usuario -> 409 ID_CONFLICT', async () => {
      const session = buildSession('sup_1');
      prisma.shiftExitReport.create.mockRejectedValue(prismaError('P2002'));
      byId = [null, null, { ...REPORT_ROW, createdById: 'otro-supervisor' }];

      await expect(service.create(baseDto(), session)).rejects.toMatchObject({
        response: { code: 'ID_CONFLICT' },
      });
      expect(storage.deleteBestEffort).toHaveBeenCalled();
    });

    it('requestedAt fuera de la ventana (>24h futuro) no rechaza: se guarda la hora del servidor', async () => {
      const dto = baseDto({ requestedAt: iso(25 * 60 * 60 * 1000) });
      const antes = Date.now();
      await service.create(dto, buildSession('sup_1'));

      const [{ data }] = prisma.shiftExitReport.create.mock.calls[0] as [
        { data: { requestedAt: Date } },
      ];
      expect(data.requestedAt.getTime()).toBeGreaterThanOrEqual(antes);
      expect(data.requestedAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('requestedAt con formato inválido sigue siendo 400 INVALID_CAPTURE_TIME', async () => {
      const dto = baseDto({ requestedAt: '2026-W01' });
      await expect(
        service.create(dto, buildSession('sup_1')),
      ).rejects.toMatchObject({ response: { code: 'INVALID_CAPTURE_TIME' } });
      expect(prisma.shiftExitReport.findFirst).not.toHaveBeenCalled();
    });

    it('shiftDate de más de 30 días de antigüedad se rechaza con INVALID_SHIFT_DATE, ANTES de buscar el turno', async () => {
      const dto = baseDto({ shiftDate: '2020-01-01' });
      await expect(
        service.create(dto, buildSession('sup_1')),
      ).rejects.toMatchObject({ response: { code: 'INVALID_SHIFT_DATE' } });
      expect(prisma.shift.findUnique).not.toHaveBeenCalled();
    });

    it('serializa por turno: toma pg_advisory_xact_lock ANTES de decidir crear/actualizar', async () => {
      await service.create(baseDto(), buildSession('sup_1'));

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const lockOrder = prisma.$executeRaw.mock.invocationCallOrder[0];
      const canonicalOrder =
        prisma.shiftExitReport.findFirst.mock.invocationCallOrder[1];
      expect(lockOrder).toBeLessThan(canonicalOrder);
    });

    describe('un reporte por turno: el turno ya tiene reporte', () => {
      const NEW_ID = '99999999-9999-4999-8999-999999999999';
      const PRIOR_CARD = {
        ...CARD,
        id: '44444444-4444-4444-8444-444444444444',
        fecha: new Date('2026-09-28T10:00:00.000Z'),
        equipo: { internalCode: 'AA-000', type: 'Cargador' },
      };

      it('sin tarjetas nuevas: devuelve el canónico sin escribir, sin PDF ni evento ni fila nueva', async () => {
        // Fila legada (cardIds vacío): la tarjeta (12:00) es anterior al
        // envío canónico (12:05), así que ya estaba en la base.
        canonicalRow = REPORT_ROW;
        prisma.registroHorometro.findMany
          .mockResolvedValueOnce([CARD])
          .mockResolvedValueOnce([CARD]);

        const res = await service.create(
          baseDto({ id: NEW_ID }),
          buildSession('sup_1'),
        );

        expect(res.id).toBe('r1');
        expect(mockedRenderPdfBuffer).not.toHaveBeenCalled();
        expect(storage.putServerFile).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
        expect(prisma.shiftExitReport.create).not.toHaveBeenCalled();
        // No escribe nada: un reintento vuelve a caer en esta rama.
        expect(prisma.shiftExitReport.update).not.toHaveBeenCalled();
        expect(res.outcome).toBe('unchanged');
      });

      it('con una tarjeta posterior al canónico: ACTUALIZA la fila (no crea), regenera con la unión, borra el PDF viejo y emite updated:true', async () => {
        canonicalRow = {
          ...REPORT_ROW,
          requestedAt: new Date('2026-09-28T11:00:00.000Z'),
        };
        // Las tarjetas previas del turno (fecha <= canónico) se re-consultan.
        prisma.registroHorometro.findMany
          .mockResolvedValueOnce([CARD]) // pedidas
          .mockResolvedValueOnce([PRIOR_CARD]); // previas
        storage.putServerFile.mockResolvedValue(
          'reports/shift-exit/2026/09/nuevo.pdf',
        );

        const res = await service.create(
          baseDto({ id: NEW_ID }),
          buildSession('sup_1', 'SUPERVISOR', 'Ana Soto'),
        );

        expect(prisma.shiftExitReport.create).not.toHaveBeenCalled();
        expect(mockedRenderPdfBuffer).toHaveBeenCalledTimes(1);
        const [docDefinition] =
          mockedBuildShiftExitReportDocDefinition.mock.calls[0];
        expect(docDefinition.cards.map((c) => c.equipoInternalCode)).toEqual([
          'AA-000',
          'EX-001',
        ]);

        const [{ where, data }] = prisma.shiftExitReport.update.mock
          .calls[0] as [
          { where: { id: string }; data: Record<string, unknown> },
        ];
        expect(where).toEqual({ id: 'r1' });
        expect(data).toMatchObject({
          fileKey: 'reports/shift-exit/2026/09/nuevo.pdf',
          cardCount: 2,
          sendCount: { increment: 1 },
          submissionIds: [NEW_ID],
          emailStatus: 'PENDING',
          notifiedAt: null,
        });

        expect(res.id).toBe('r1');
        expect(res.outcome).toBe('updated');
        expect(storage.deleteBestEffort).toHaveBeenCalledWith(
          'reports/shift-exit/2026/09/r1.pdf',
        );
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
          expect.objectContaining({
            reportId: 'r1',
            cardCount: 2,
            updated: true,
          }),
        );
      });

      it('con cardIds guardado: una tarjeta de turno pasado cargada tarde (fecha <= requestedAt) pero fuera de cardIds cuenta como nueva', async () => {
        // `fecha` (12:00) <= requestedAt (12:05), pero el reporte solo cubría PRIOR_CARD.
        canonicalRow = { ...REPORT_ROW, cardIds: [PRIOR_CARD.id] };
        prisma.registroHorometro.findMany
          .mockResolvedValueOnce([CARD]) // pedidas
          .mockResolvedValueOnce([PRIOR_CARD]); // base por cardIds

        await service.create(baseDto({ id: NEW_ID }), buildSession('sup_1'));

        const [baseQuery] = prisma.registroHorometro.findMany.mock.calls[1] as [
          { where: Record<string, unknown> },
        ];
        expect(baseQuery.where).toMatchObject({
          id: { in: [PRIOR_CARD.id] },
        });
        expect(mockedRenderPdfBuffer).toHaveBeenCalledTimes(1);
        const [{ data }] = prisma.shiftExitReport.update.mock.calls[0] as [
          { data: Record<string, unknown> },
        ];
        expect(data).toMatchObject({
          cardCount: 2,
          cardIds: [PRIOR_CARD.id, CARD.id],
        });
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
          expect.objectContaining({ updated: true }),
        );
      });

      it('con cardIds guardado y todas las pedidas ya incluidas: no regenera', async () => {
        canonicalRow = { ...REPORT_ROW, cardIds: [CARD.id] };
        prisma.registroHorometro.findMany
          .mockResolvedValueOnce([CARD])
          .mockResolvedValueOnce([CARD]);

        await service.create(baseDto({ id: NEW_ID }), buildSession('sup_1'));

        expect(mockedRenderPdfBuffer).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('el primer envío del turno emite updated:false', async () => {
        await service.create(baseDto(), buildSession('sup_1'));

        expect(eventEmitter.emit).toHaveBeenCalledWith(
          DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
          expect.objectContaining({ updated: false }),
        );
      });

      it('si la tx falla tras subir el PDF nuevo, lo descarta (best-effort) y NO borra el viejo', async () => {
        canonicalRow = {
          ...REPORT_ROW,
          requestedAt: new Date('2026-09-28T11:00:00.000Z'),
        };
        prisma.registroHorometro.findMany
          .mockResolvedValueOnce([CARD])
          .mockResolvedValueOnce([]);
        prisma.shiftExitReport.update.mockRejectedValue(new Error('boom'));

        await expect(
          service.create(baseDto({ id: NEW_ID }), buildSession('sup_1')),
        ).rejects.toThrow('boom');
        expect(storage.deleteBestEffort).toHaveBeenCalledTimes(1);
        expect(storage.deleteBestEffort).toHaveBeenCalledWith(
          'reports/shift-exit/2026/09/r1.pdf',
        );
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });
    });

    describe('supervisorName truncado a 120 chars', () => {
      it('un nombre de más de 120 chars se trunca en el PDF y en el evento (correo)', async () => {
        const nombreLargo = 'A'.repeat(150);
        const session = buildSession('sup_1', 'SUPERVISOR', nombreLargo);

        await service.create(baseDto(), session);

        const [docDefinition] = mockedBuildShiftExitReportDocDefinition.mock
          .calls[0] as [{ supervisorName: string }];
        expect(docDefinition.supervisorName).toHaveLength(120);
        expect(docDefinition.supervisorName).toBe('A'.repeat(120));

        expect(eventEmitter.emit).toHaveBeenCalledWith(
          DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
          expect.objectContaining({ supervisorName: 'A'.repeat(120) }),
        );
      });

      it('un nombre de 120 chars o menos no se toca', async () => {
        const session = buildSession('sup_1', 'SUPERVISOR', 'Ana Soto');

        await service.create(baseDto(), session);

        expect(eventEmitter.emit).toHaveBeenCalledWith(
          DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
          expect.objectContaining({ supervisorName: 'Ana Soto' }),
        );
      });
    });
  });

  describe('getSignedFileUrl', () => {
    const REPORT = {
      id: 'r1',
      fileKey: 'reports/shift-exit/2026/09/r1.pdf',
      fileName: 'reporte.pdf',
      createdById: 'sup_1',
    };

    it('el creador puede descargar su propio reporte', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(REPORT);
      storage.sign.mockResolvedValue('https://minio.local/signed/r1.pdf');

      const url = await service.getSignedFileUrl('r1', buildSession('sup_1'));

      expect(url).toBe('https://minio.local/signed/r1.pdf');
      expect(storage.sign).toHaveBeenCalledWith(REPORT.fileKey, {
        fileName: REPORT.fileName,
      });
    });

    it('ADMIN puede descargar el reporte de otro supervisor', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(REPORT);
      storage.sign.mockResolvedValue('https://minio.local/signed/r1.pdf');

      await expect(
        service.getSignedFileUrl(
          'r1',
          buildSession('admin_1', 'ADMIN', 'Admin'),
        ),
      ).resolves.toBe('https://minio.local/signed/r1.pdf');
    });

    it('SECRETARIA puede descargar el reporte de cualquier supervisor', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(REPORT);
      storage.sign.mockResolvedValue('https://minio.local/signed/r1.pdf');

      await expect(
        service.getSignedFileUrl(
          'r1',
          buildSession('sec_1', 'SECRETARIA', 'Berenice'),
        ),
      ).resolves.toBe('https://minio.local/signed/r1.pdf');
    });

    it('otro supervisor -> 403 NOT_OWNER', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(REPORT);

      await expect(
        service.getSignedFileUrl('r1', buildSession('otro-sup')),
      ).rejects.toMatchObject({ response: { code: 'NOT_OWNER' } });
    });

    it('reporte inexistente -> 404', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(null);

      await expect(
        service.getSignedFileUrl('no-existe', buildSession('sup_1')),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('markEmailStatus', () => {
    it('transiciona desde PENDING al status final y setea notifiedAt', async () => {
      prisma.shiftExitReport.updateMany.mockResolvedValue({ count: 1 });

      await service.markEmailStatus('r1', 'SENT', 'key-1');

      expect(prisma.shiftExitReport.updateMany).toHaveBeenCalledWith({
        // fileKey: un envío previo en vuelo no pisa el estado del ciclo nuevo.
        where: { id: 'r1', fileKey: 'key-1', emailStatus: 'PENDING' },
        data: { emailStatus: 'SENT', notifiedAt: expect.any(Date) as Date },
      });
    });

    it('el `where` exige emailStatus=PENDING — un evento reprocesado no pisa un estado terminal ya guardado', async () => {
      // count=0: la fila ya no está en PENDING (otro procesamiento del mismo
      // evento ya la dejó en un estado terminal) — `updateMany` no hace nada,
      // sin lanzar.
      prisma.shiftExitReport.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.markEmailStatus('r1', 'FAILED', 'key-1'),
      ).resolves.toBeUndefined();
    });
  });

  describe('getAttachment', () => {
    it('devuelve filename/content/contentType leyendo storage por fileKey', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue({
        id: 'r1',
        fileKey: 'reports/shift-exit/2026/09/r1.pdf',
        fileName: 'reporte-salida-2026-09-28-diurno.pdf',
      });
      storage.getObjectBuffer.mockResolvedValue(Buffer.from('%PDF-1.4'));

      const attachment = await service.getAttachment('r1');

      expect(storage.getObjectBuffer).toHaveBeenCalledWith(
        'reports/shift-exit/2026/09/r1.pdf',
      );
      expect(attachment).toEqual({
        filename: 'reporte-salida-2026-09-28-diurno.pdf',
        content: Buffer.from('%PDF-1.4'),
        contentType: 'application/pdf',
      });
    });

    it('reporte inexistente -> 404', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(null);

      await expect(service.getAttachment('no-existe')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.getObjectBuffer).not.toHaveBeenCalled();
    });
  });

  describe('remove — borrar un envío duplicado', () => {
    const EDITOR = { id: 'admin_1', name: 'Admin' };

    it('deja la traza en el historial, borra la fila y después el PDF', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue({
        id: 'r1',
        fileKey: 'reports/shift-exit/2026/09/r1.pdf',
        cardCount: 3,
        createdAt: new Date('2026-09-28T20:00:00.000Z'),
        shift: SHIFT,
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'sup_1', name: 'Ana Soto' },
      ]);

      await service.remove('r1', EDITOR);

      expect(changeLog.record).toHaveBeenCalledWith(
        prisma,
        'shift_exit_report',
        'r1',
        EDITOR,
        expect.arrayContaining([
          expect.objectContaining({ label: 'Supervisor', before: 'Ana Soto' }),
          expect.objectContaining({ label: 'Equipos', before: '3' }),
          expect.objectContaining({ label: 'Turno', before: 'DIURNO' }),
        ]),
        'DELETE',
      );
      expect(prisma.shiftExitReport.delete).toHaveBeenCalledWith({
        where: { id: 'r1' },
      });
      expect(storage.deleteBestEffort).toHaveBeenCalledWith(
        'reports/shift-exit/2026/09/r1.pdf',
      );
      // Su notificación abriría un PDF que ya no existe: se va con el reporte.
      expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
        where: {
          tipo: 'shift.exit-report',
          data: { path: ['reportId'], equals: 'r1' },
        },
      });
    });

    it('reporte inexistente -> 404 sin tocar nada', async () => {
      prisma.shiftExitReport.findUnique.mockResolvedValue(null);

      await expect(service.remove('no-existe', EDITOR)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(changeLog.record).not.toHaveBeenCalled();
      expect(prisma.shiftExitReport.delete).not.toHaveBeenCalled();
      expect(prisma.notification.deleteMany).not.toHaveBeenCalled();
      expect(storage.deleteBestEffort).not.toHaveBeenCalled();
    });
  });
});
