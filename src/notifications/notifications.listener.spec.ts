import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { ROLES } from '../auth/roles';
import { MailService } from '../mail/mail.service';
import { ShiftReportsService } from '../shifts/shift-reports.service';
import { NotificationsListener } from './notifications.listener';
import { NotificationsService } from './notifications.service';

describe('NotificationsListener', () => {
  let listener: NotificationsListener;

  const createForRoles = jest.fn();
  const createForUser = jest.fn();
  const resolveEquipoId = jest.fn();
  const notifyRolesWithAttachment = jest.fn();
  const deleteByTypeAndReportId = jest.fn();
  const isConfigured = jest.fn();
  const getAttachment = jest.fn();
  const markEmailStatus = jest.fn();

  const PDF_ATTACHMENT = {
    filename: 'reporte-salida-2026-09-28-diurno.pdf',
    content: Buffer.from('%PDF-1.4'),
    contentType: 'application/pdf',
  };

  beforeEach(async () => {
    createForRoles.mockReset().mockResolvedValue([]);
    createForUser.mockReset().mockResolvedValue(undefined);
    // Por defecto el resolver "pasa" el mismo ref que recibe, como si ya
    // fuera un id válido — los tests que necesitan simular código→id o
    // ref-no-encontrado sobreescriben esto puntualmente.
    resolveEquipoId
      .mockReset()
      .mockImplementation((ref: string | null) => Promise.resolve(ref ?? null));
    deleteByTypeAndReportId.mockReset().mockResolvedValue(1);
    notifyRolesWithAttachment
      .mockReset()
      .mockResolvedValue({ recipientCount: 1, allEmailsSent: true });
    isConfigured.mockReset().mockReturnValue(true);
    getAttachment.mockReset().mockResolvedValue(PDF_ATTACHMENT);
    markEmailStatus.mockReset().mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsListener,
        {
          provide: NotificationsService,
          useValue: {
            createForRoles,
            createForUser,
            resolveEquipoId,
            notifyRolesWithAttachment,
            deleteByTypeAndReportId,
          },
        },
        { provide: MailService, useValue: { isConfigured } },
        {
          provide: ShiftReportsService,
          useValue: { getAttachment, markEmailStatus },
        },
      ],
    }).compile();

    listener = module.get<NotificationsListener>(NotificationsListener);
  });

  it('fuel.loaded avisa a ADMIN (sin quien la registró, sin correo) con la carga para abrirla', async () => {
    await listener.onFuelLoaded({
      cargaId: 'c1',
      cardId: 'card_1',
      equipmentId: 'e9',
      equipmentCode: 'MB-008',
      liters: 42.5,
      reading: 22037,
      unit: 'km',
      origin: 'TARJETA_ABIERTA',
      actorId: 'sup_1',
      actorName: 'Jorge SMI',
      actorRole: 'SUPERVISOR',
    });

    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.ADMIN],
      {
        tipo: 'fuel.loaded',
        titulo: 'Carga de combustible · MB-008',
        cuerpo: '42,5 L a 22.037 km · Supervisor Jorge SMI · tarjeta abierta',
        data: {
          cargaId: 'c1',
          cardId: 'card_1',
          equipmentId: 'e9',
          origin: 'TARJETA_ABIERTA',
        },
      },
      { excludeUserIds: ['sup_1'], email: false },
    );
  });

  it('fuel.loaded al cerrar la tarjeta lo dice en el cuerpo', async () => {
    await listener.onFuelLoaded({
      cargaId: 'c2',
      cardId: 'card_1',
      equipmentId: 'e9',
      equipmentCode: 'MB-008',
      liters: 30,
      reading: 22100,
      unit: 'km',
      origin: 'CIERRE',
      actorId: 'adm_1',
      actorName: 'Ana Admin',
      actorRole: 'ADMIN',
    });

    const [, input] = createForRoles.mock.calls[0] as [
      unknown,
      { cuerpo: string },
    ];
    expect(input.cuerpo).toBe(
      '30 L a 22.100 km · Administrador Ana Admin · al cerrar la tarjeta',
    );
  });

  /** La alerta va a mantenedores y administrador. */
  it('hallazgo.created notifica a MANTENEDOR + ADMIN, no a SUPERVISOR', async () => {
    await listener.onHallazgoCreated({
      hallazgoId: 'h1',
      equipoId: 'e1',
      equipoCodigo: 'CA-011',
      prioridad: 'CRITICA',
      descripcion: 'Fuga de aceite',
    });

    expect(createForRoles).toHaveBeenCalledTimes(1);
    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.MANTENEDOR, ROLES.ADMIN],
      expect.objectContaining({
        tipo: 'hallazgo.created',
        titulo: 'Hallazgo de prioridad crítica en CA-011',
        data: { hallazgoId: 'h1', equipoId: 'e1' },
      }),
    );
  });

  it('un hallazgo de ZONA avisa solo al ADMIN (no hay máquina para el taller)', async () => {
    await listener.onHallazgoCreated({
      hallazgoId: 'h2',
      tipo: 'ZONA',
      zona: 'Cancha norte (Kainita)',
      equipoId: null,
      prioridad: 'ALTA',
      descripcion: 'Bache en la entrada',
    });

    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.ADMIN],
      expect.objectContaining({
        titulo: 'Hallazgo de zona de prioridad alta en Cancha norte (Kainita)',
      }),
    );
  });

  it('orden.assigned notifica al asignado (createForUser) y a SUPERVISOR (createForRoles)', async () => {
    await listener.onOrdenAssigned({
      ordenId: 'o1',
      equipoId: 'e1',
      asignadoId: 'u1',
      titulo: 'Cambio de aceite',
    });

    expect(createForUser).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ tipo: 'orden.assigned' }),
    );
    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.SUPERVISOR],
      expect.objectContaining({ tipo: 'orden.assigned' }),
    );
  });

  it('orden.assigned sin asignadoId solo notifica a SUPERVISOR', async () => {
    await listener.onOrdenAssigned({
      ordenId: 'o1',
      equipoId: null,
      asignadoId: null,
      titulo: 'Cambio de aceite',
    });

    expect(createForUser).not.toHaveBeenCalled();
    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.SUPERVISOR],
      expect.anything(),
    );
  });

  it('orden.assigned con equipoId como código lo resuelve al id real en data', async () => {
    // OrdenTrabajo.equipoId es soft-ref: la UI de creación de OT puede haber
    // guardado el código ("EX-001") en vez del id (cuid) — el listener debe
    // resolverlo antes de propagarlo, para que el front navegue bien.
    resolveEquipoId.mockResolvedValue('cuid_real_e1');

    await listener.onOrdenAssigned({
      ordenId: 'o1',
      equipoId: 'EX-001',
      asignadoId: 'u1',
      titulo: 'Cambio de aceite',
    });

    expect(resolveEquipoId).toHaveBeenCalledWith('EX-001');
    expect(createForUser).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        data: { ordenId: 'o1', equipoId: 'cuid_real_e1' },
      }),
    );
    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.SUPERVISOR],
      expect.objectContaining({
        data: { ordenId: 'o1', equipoId: 'cuid_real_e1' },
      }),
    );
  });

  it('orden.assigned con equipoId que no resuelve a ningún equipo deja equipoId null en data', async () => {
    resolveEquipoId.mockResolvedValue(null);

    await listener.onOrdenAssigned({
      ordenId: 'o1',
      equipoId: 'REF-INEXISTENTE',
      asignadoId: 'u1',
      titulo: 'Cambio de aceite',
    });

    expect(createForUser).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        data: { ordenId: 'o1', equipoId: null },
      }),
    );
  });

  it('orden.completed notifica a SUPERVISOR + ADMIN', async () => {
    await listener.onOrdenCompleted({
      ordenId: 'o1',
      equipoId: 'e1',
      titulo: 'Cambio de aceite',
    });

    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.SUPERVISOR, ROLES.ADMIN],
      expect.objectContaining({ tipo: 'orden.completed' }),
    );
  });

  it('preventive-service.due notifica a MANTENEDOR + ADMIN con la orden creada', async () => {
    await listener.onPreventiveServiceDue({
      equipmentId: 'e1',
      equipmentCode: 'BD-005',
      ordenId: 'ot1',
      milestone: 250,
      unit: 'h',
      remaining: 150,
    });

    expect(createForRoles).toHaveBeenCalledTimes(1);
    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.MANTENEDOR, ROLES.ADMIN, ROLES.SECRETARIA],
      expect.objectContaining({
        tipo: 'preventive-service.due',
        titulo: 'Mantención preventiva 250 h: BD-005',
        cuerpo:
          'A BD-005 le faltan 150 h para la mantención de las 250 h. La orden ya está en el tablero del taller.',
        data: { equipmentId: 'e1', ordenId: 'ot1' },
      }),
    );
  });

  it('item.low-stock notifica a ADMIN + SUPERVISOR', async () => {
    await listener.onItemLowStock({
      itemId: 'i1',
      itemName: 'Filtro de aceite',
      branchId: 'b1',
      branchName: 'Faena Norte',
      quantity: 2,
      minimumQuantity: 5,
    });

    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.ADMIN, ROLES.SUPERVISOR],
      expect.objectContaining({ tipo: 'item.low-stock' }),
    );
  });

  it('nombra la bodega en el cuerpo del aviso', async () => {
    await listener.onItemLowStock({
      itemId: 'i1',
      itemName: 'Filtro de aceite',
      branchId: 'b1',
      branchName: 'Faena Norte',
      quantity: 2,
      minimumQuantity: 5,
    });

    // Con existencias por sucursal, "quedan 2" sin decir dónde no le dice a
    // nadie si le toca reponer a él.
    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.ADMIN, ROLES.SUPERVISOR],
      expect.objectContaining({
        cuerpo: 'Quedan 2 en Faena Norte (mínimo 5)',
      }),
    );
  });

  it('shift.open-cards avisa SOLO al supervisor del turno, con los equipos abiertos', async () => {
    await listener.onShiftEndedWithOpenCards({
      supervisorId: 'sup_1',
      shiftId: 'shift_1',
      shiftDate: '2026-11-13',
      shiftType: 'DIURNO',
      equipmentCodes: ['CA-11', 'EX-02'],
    });

    expect(createForRoles).not.toHaveBeenCalled();
    expect(createForUser).toHaveBeenCalledWith('sup_1', {
      tipo: 'shift.open-cards',
      titulo: 'Terminó tu turno con equipos abiertos',
      cuerpo:
        'Te quedaron abiertos 2 equipos (CA-11, EX-02) del turno diurno del 13-11-2026. ' +
        'Ciérralos con el horómetro final: mientras sigan abiertos, el turno siguiente no los puede registrar. ' +
        'Si ya los cerraste sin señal, abre la app con internet y espera a que diga «Todo sincronizado»: el cierre sigue guardado en tu teléfono.',
      data: {
        shiftId: 'shift_1',
        shiftDate: '2026-11-13',
        shiftType: 'DIURNO',
      },
    });
  });

  it('shift.open-cards-overdue insiste al supervisor y avisa al administrador (sin correo, sin él mismo)', async () => {
    await listener.onShiftOpenCardsOverdue({
      supervisorId: 'sup_1',
      supervisorName: 'Johan Ibaceta',
      shiftId: 'shift_1',
      shiftDate: '2026-12-13',
      shiftType: 'NOCTURNO',
      equipmentCodes: ['SEM 03', 'SEM 06'],
    });

    expect(createForUser).toHaveBeenCalledWith('sup_1', {
      tipo: 'shift.open-cards',
      titulo: 'Siguen abiertos equipos de tu turno',
      cuerpo:
        'SEM 03, SEM 06 del turno nocturno del 13-12-2026 siguen abiertos en el sistema y el turno siguiente no los puede usar. ' +
        'Si ya los cerraste sin señal, abre la app con internet y espera a que diga «Todo sincronizado»: el cierre sigue guardado en tu teléfono.',
      data: {
        shiftId: 'shift_1',
        shiftDate: '2026-12-13',
        shiftType: 'NOCTURNO',
      },
    });
    expect(createForRoles).toHaveBeenCalledWith(
      ['ADMIN'],
      {
        tipo: 'shift.open-cards-overdue',
        titulo: '2 equipos siguen abiertos a nombre de Johan Ibaceta',
        cuerpo:
          'SEM 03, SEM 06 del turno nocturno del 13-12-2026 siguen abiertos: el turno siguiente no los puede registrar. ' +
          'Puede que Johan Ibaceta los haya cerrado sin señal y el cierre siga en su teléfono: pídele que abra la app con internet. ' +
          'Si no los cerró, puedes cerrarlos desde Flota.',
        data: {
          shiftId: 'shift_1',
          shiftDate: '2026-12-13',
          shiftType: 'NOCTURNO',
          equipmentCodes: ['SEM 03', 'SEM 06'],
        },
      },
      { excludeUserIds: ['sup_1'], email: false },
    );
  });

  describe('shift.exit-report', () => {
    const EVENT = {
      reportId: 'report-1',
      shiftId: 'shift-1',
      fileKey: 'reports/shift-exit/2026/09/report-1.pdf',
      fileName: 'reporte-salida-2026-09-28-diurno.pdf',
      cardCount: 3,
      supervisorName: 'Juan Pérez',
      shiftDate: '2026-09-28',
      shiftType: 'DIURNO',
    };

    it('pide el adjunto, notifica a ADMIN con adjunto y marca emailStatus SENT', async () => {
      await listener.onShiftExitReportSent(EVENT);

      expect(getAttachment).toHaveBeenCalledWith('report-1');
      expect(notifyRolesWithAttachment).toHaveBeenCalledWith(
        [ROLES.ADMIN],
        expect.objectContaining({
          tipo: 'shift.exit-report',
          data: { reportId: 'report-1', shiftId: 'shift-1' },
        }),
        [PDF_ATTACHMENT],
        expect.anything(),
      );
      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'SENT',
        EVENT.fileKey,
      );
    });

    it('reporte nuevo: NO borra notificaciones anteriores', async () => {
      await listener.onShiftExitReportSent(EVENT);

      expect(deleteByTypeAndReportId).not.toHaveBeenCalled();
    });

    it('reporte ACTUALIZADO: reemplaza el aviso anterior del reporte y manda el correo con el PDF', async () => {
      await listener.onShiftExitReportSent({
        ...EVENT,
        supervisorName: 'Johan Ibaceta',
        shiftDate: '2026-12-09',
        shiftType: 'NOCTURNO',
        updated: true,
      });

      expect(deleteByTypeAndReportId).toHaveBeenCalledWith(
        'shift.exit-report',
        'report-1',
      );
      expect(deleteByTypeAndReportId.mock.invocationCallOrder[0]).toBeLessThan(
        notifyRolesWithAttachment.mock.invocationCallOrder[0],
      );
      expect(notifyRolesWithAttachment).toHaveBeenCalledWith(
        [ROLES.ADMIN],
        expect.objectContaining({
          titulo:
            'Reporte de salida actualizado: Johan Ibaceta · 09-dic Nocturno · 3 equipos',
        }),
        [PDF_ATTACHMENT],
        expect.anything(),
      );
      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'SENT',
        EVENT.fileKey,
      );
    });

    it('si getAttachment falla (PDF viejo ya borrado), no propaga y marca FAILED con el fileKey del evento (el guard de fileKey lo descarta si ya hay ciclo nuevo)', async () => {
      getAttachment.mockRejectedValue(new Error('NoSuchKey'));

      await expect(
        listener.onShiftExitReportSent(EVENT),
      ).resolves.toBeUndefined();

      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'FAILED',
        EVENT.fileKey,
      );
    });

    it('sin SMTP configurado, NO pide el adjunto, igual crea la notificación in-app y marca SKIPPED', async () => {
      isConfigured.mockReturnValue(false);

      await listener.onShiftExitReportSent(EVENT);

      expect(getAttachment).not.toHaveBeenCalled();
      expect(createForRoles).toHaveBeenCalledWith(
        [ROLES.ADMIN],
        expect.objectContaining({ tipo: 'shift.exit-report' }),
      );
      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'SKIPPED',
        EVENT.fileKey,
      );
    });

    it('sin destinatarios (recipientCount=0), marca SKIPPED', async () => {
      notifyRolesWithAttachment.mockResolvedValue({
        recipientCount: 0,
        allEmailsSent: false,
      });

      await listener.onShiftExitReportSent(EVENT);

      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'SKIPPED',
        EVENT.fileKey,
      );
    });

    it('si algún correo falla (allEmailsSent=false con destinatarios), marca FAILED', async () => {
      notifyRolesWithAttachment.mockResolvedValue({
        recipientCount: 2,
        allEmailsSent: false,
      });

      await listener.onShiftExitReportSent(EVENT);

      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'FAILED',
        EVENT.fileKey,
      );
    });

    it('si algo lanza (ej. storage caído), marca FAILED y NUNCA propaga la excepción', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      getAttachment.mockRejectedValue(new Error('bucket caído'));

      await expect(
        listener.onShiftExitReportSent(EVENT),
      ).resolves.toBeUndefined();

      expect(markEmailStatus).toHaveBeenCalledWith(
        'report-1',
        'FAILED',
        EVENT.fileKey,
      );
      errorSpy.mockRestore();
    });

    it('si falla markEmailStatus, tampoco propaga la excepción', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      markEmailStatus.mockRejectedValue(new Error('db caída'));

      await expect(
        listener.onShiftExitReportSent(EVENT),
      ).resolves.toBeUndefined();
      errorSpy.mockRestore();
    });
  });

  /** Cada edición de un registro enviado se avisa al admin. */
  it('record.edited avisa al ADMIN con cada dato y su antes y después', async () => {
    await listener.onRecordEdited({
      entity: 'trabajo_extra',
      entityId: 't1',
      entityArticle: 'el',
      entityLabel: 'trabajo extra de CA-011 del 01-10-2026',
      editedBy: 'Limbert Villacorta',
      changes: [
        { label: 'Horómetro final', before: '1.212 h', after: '1.214,5 h' },
        { label: 'Operador', before: 'Juan Rojas', after: 'Pedro Soto' },
      ],
    });

    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.ADMIN],
      expect.objectContaining({
        tipo: 'record.edited',
        titulo:
          'Limbert Villacorta modificó el trabajo extra de CA-011 del 01-10-2026',
        cuerpo:
          'Horómetro final: 1.212 h → 1.214,5 h\nOperador: Juan Rojas → Pedro Soto',
        data: { entity: 'trabajo_extra', entityId: 't1' },
      }),
    );
  });

  it('record.edited concuerda el artículo con el registro («la tarjeta»)', async () => {
    await listener.onRecordEdited({
      entity: 'shift_card',
      entityId: 'c1',
      entityArticle: 'la',
      entityLabel: 'tarjeta de turno de BD-005 del 04-10-2026',
      editedBy: 'Supervisor SMI',
      changes: [{ label: 'Litros', before: '10', after: '12' }],
    });

    expect(createForRoles).toHaveBeenCalledWith(
      [ROLES.ADMIN],
      expect.objectContaining({
        titulo:
          'Supervisor SMI modificó la tarjeta de turno de BD-005 del 04-10-2026',
      }),
    );
  });
});
