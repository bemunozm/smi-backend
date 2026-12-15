import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { ROLES } from '../auth/roles';
import { PrismaService } from '../common/prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { UsersService } from '../users/users.service';
import { NotificationsService } from './notifications.service';
import { PushService } from './push.service';

describe('NotificationsService', () => {
  let service: NotificationsService;

  const findMany = jest.fn();
  const count = jest.fn();
  const updateMany = jest.fn();
  const create = jest.fn();
  const deleteMany = jest.fn();
  const findUniqueUser = jest.fn();
  const sendMail = jest.fn();
  const findByRole = jest.fn();
  const sendToUser = jest.fn();

  beforeEach(async () => {
    sendToUser.mockReset();
    sendToUser.mockResolvedValue(undefined);
    findMany.mockReset();
    count.mockReset();
    updateMany.mockReset();
    create.mockReset();
    deleteMany.mockReset();
    findUniqueUser.mockReset();
    sendMail.mockReset();
    findByRole.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        {
          provide: PrismaService,
          useValue: {
            notification: { findMany, count, updateMany, create, deleteMany },
            user: { findUnique: findUniqueUser },
          },
        },
        { provide: MailService, useValue: { sendMail } },
        { provide: UsersService, useValue: { findByRole } },
        { provide: PushService, useValue: { sendToUser } },
      ],
    }).compile();

    service = module.get<NotificationsService>(NotificationsService);
  });

  describe('createForUser', () => {
    it('crea la fila y envía el correo cuando el usuario tiene email resoluble', async () => {
      create.mockResolvedValue({ id: 'n1', userId: 'u1' });
      findUniqueUser.mockResolvedValue({ email: 'u1@smi.local' });

      await service.createForUser('u1', {
        tipo: 'orden.assigned',
        titulo: 'Orden asignada',
        cuerpo: 'detalle',
      });

      expect(create).toHaveBeenCalledWith({
        data: {
          userId: 'u1',
          tipo: 'orden.assigned',
          titulo: 'Orden asignada',
          cuerpo: 'detalle',
          data: undefined,
        },
      });
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'u1@smi.local',
          subject: 'Orden asignada',
        }),
      );
    });

    it('crea la fila y omite el correo cuando el usuario no tiene email resoluble', async () => {
      create.mockResolvedValue({ id: 'n1', userId: 'u1' });
      findUniqueUser.mockResolvedValue(null);

      await service.createForUser('u1', {
        tipo: 'orden.assigned',
        titulo: 'Orden asignada',
        cuerpo: 'detalle',
      });

      expect(create).toHaveBeenCalled();
      expect(sendMail).not.toHaveBeenCalled();
    });
  });

  describe('createForRoles', () => {
    it('excludeUserIds deja fuera a quien hizo la acción, y email: false no manda correo (solo in-app + push)', async () => {
      findByRole.mockResolvedValue([
        { id: 'u1', email: 'admin1@smi.local', name: 'Admin 1' },
        { id: 'u2', email: 'admin2@smi.local', name: 'Admin 2' },
      ]);
      create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: `n-${data.userId as string}`, ...data }),
      );

      const result = await service.createForRoles(
        [ROLES.ADMIN],
        { tipo: 'fuel.loaded', titulo: 'Carga', cuerpo: '40 L' },
        { excludeUserIds: ['u1'], email: false },
      );

      expect(result).toHaveLength(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: 'u2' }) as unknown,
        }),
      );
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('crea una fila y envía un correo por cada usuario de los roles destino', async () => {
      findByRole.mockImplementation((role: string) => {
        if (role === ROLES.ADMIN) {
          return Promise.resolve([
            { id: 'u1', email: 'admin@smi.local', name: 'Admin' },
          ]);
        }
        if (role === ROLES.SUPERVISOR) {
          return Promise.resolve([
            { id: 'u2', email: 'sup@smi.local', name: 'Supervisor' },
          ]);
        }
        return Promise.resolve([]);
      });
      create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: `n-${data.userId as string}`, ...data }),
      );

      const result = await service.createForRoles(
        [ROLES.ADMIN, ROLES.SUPERVISOR],
        { tipo: 'hallazgo.created', titulo: 'Nuevo hallazgo', cuerpo: 'desc' },
      );

      expect(findByRole).toHaveBeenCalledWith(ROLES.ADMIN);
      expect(findByRole).toHaveBeenCalledWith(ROLES.SUPERVISOR);
      expect(create).toHaveBeenCalledTimes(2);
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'admin@smi.local',
          subject: 'Nuevo hallazgo',
        }),
      );
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'sup@smi.local',
          subject: 'Nuevo hallazgo',
        }),
      );
      expect(result).toHaveLength(2);
    });

    it('dedupea destinatarios que aparecen en más de un rol resuelto', async () => {
      findByRole.mockResolvedValue([
        { id: 'u1', email: 'dup@smi.local', name: 'Dup' },
      ]);
      create.mockResolvedValue({ id: 'n-u1' });

      await service.createForRoles([ROLES.ADMIN, ROLES.SUPERVISOR], {
        tipo: 'orden.completed',
        titulo: 'x',
        cuerpo: 'y',
      });

      expect(create).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });
  });

  describe('notifyRolesWithAttachment', () => {
    const ATTACHMENTS = [
      {
        filename: 'reporte.pdf',
        content: Buffer.from('%PDF-1.4'),
        contentType: 'application/pdf',
      },
    ];

    it('crea una fila por cada ADMIN, adjunta el PDF y reporta allEmailsSent=true', async () => {
      findByRole.mockResolvedValue([
        { id: 'a1', email: 'admin1@smi.local', name: 'Admin 1' },
        { id: 'a2', email: 'admin2@smi.local', name: 'Admin 2' },
      ]);
      create.mockResolvedValue({ id: 'n1' });
      sendMail.mockResolvedValue(true);

      const result = await service.notifyRolesWithAttachment(
        [ROLES.ADMIN],
        { tipo: 'shift.exit-report', titulo: 'Reporte', cuerpo: 'detalle' },
        ATTACHMENTS,
        ['sergio@cliente.cl'],
      );

      expect(create).toHaveBeenCalledTimes(2);
      expect(sendMail).toHaveBeenCalledTimes(3); // 2 ADMIN + 1 extra
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'sergio@cliente.cl',
          attachments: ATTACHMENTS,
        }),
      );
      expect(result).toEqual({ recipientCount: 3, allEmailsSent: true });
    });

    it('los extraEmails NO generan fila Notification (no tienen cuenta)', async () => {
      findByRole.mockResolvedValue([]);
      sendMail.mockResolvedValue(true);

      await service.notifyRolesWithAttachment(
        [ROLES.ADMIN],
        { tipo: 'shift.exit-report', titulo: 't', cuerpo: 'c' },
        ATTACHMENTS,
        ['sergio@cliente.cl'],
      );

      expect(create).not.toHaveBeenCalled();
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('si un solo correo falla, allEmailsSent es false', async () => {
      findByRole.mockResolvedValue([
        { id: 'a1', email: 'admin1@smi.local', name: 'Admin 1' },
      ]);
      create.mockResolvedValue({ id: 'n1' });
      sendMail.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const result = await service.notifyRolesWithAttachment(
        [ROLES.ADMIN],
        { tipo: 'shift.exit-report', titulo: 't', cuerpo: 'c' },
        ATTACHMENTS,
        ['sergio@cliente.cl'],
      );

      expect(result.allEmailsSent).toBe(false);
    });

    it('sin destinatarios (ni roles ni extra), recipientCount=0 y allEmailsSent=false', async () => {
      findByRole.mockResolvedValue([]);

      const result = await service.notifyRolesWithAttachment(
        [ROLES.ADMIN],
        { tipo: 'shift.exit-report', titulo: 't', cuerpo: 'c' },
        ATTACHMENTS,
      );

      expect(result).toEqual({ recipientCount: 0, allEmailsSent: false });
      expect(sendMail).not.toHaveBeenCalled();
    });
  });

  describe('markRead', () => {
    it('lanza NotFoundException cuando el userId no coincide con el dueño (ownership)', async () => {
      updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.markRead('otro-usuario', 'notif-1'),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'notif-1', userId: 'otro-usuario' },
        data: { leida: true },
      });
    });

    it('no lanza cuando el usuario es dueño de la notificación', async () => {
      updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.markRead('dueno', 'notif-1'),
      ).resolves.toBeUndefined();
    });
  });

  describe('unreadCount', () => {
    it('cuenta solo las notificaciones no leídas del usuario', async () => {
      count.mockResolvedValue(4);

      const result = await service.unreadCount('u1');

      expect(result).toBe(4);
      expect(count).toHaveBeenCalledWith({
        where: { userId: 'u1', leida: false },
      });
    });
  });

  describe('markAllRead', () => {
    it('marca como leídas todas las notificaciones no leídas del usuario', async () => {
      updateMany.mockResolvedValue({ count: 7 });

      await service.markAllRead('u1');

      expect(updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', leida: false },
        data: { leida: true },
      });
    });
  });

  describe('deleteByTypeAndReportId', () => {
    it('borra las notificaciones del tipo cuyo data.reportId coincide', async () => {
      deleteMany.mockResolvedValue({ count: 2 });

      const count = await service.deleteByTypeAndReportId(
        'shift.exit-report',
        'r1',
      );

      expect(count).toBe(2);
      expect(deleteMany).toHaveBeenCalledWith({
        where: {
          tipo: 'shift.exit-report',
          data: { path: ['reportId'], equals: 'r1' },
        },
      });
    });
  });
});

/**
 * Canal push: cuelga de `createNotificationRow` (único punto de escritura),
 * así que TODO camino que crea una fila dispara `PushService.sendToUser`.
 */
describe('NotificationsService — push', () => {
  // Redeclarado acá (el describe de arriba cierra su scope): mismo módulo de
  // testing, con `sendToUser` como protagonista.
  const findMany = jest.fn();
  const count = jest.fn();
  const updateMany = jest.fn();
  const create = jest.fn();
  const findUniqueUser = jest.fn();
  const sendMail = jest.fn();
  const findByRole = jest.fn();
  const sendToUser = jest.fn();

  let service: NotificationsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    sendToUser.mockResolvedValue(undefined);
    findUniqueUser.mockResolvedValue({ email: 'u1@smi.local' });
    sendMail.mockResolvedValue(true);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        {
          provide: PrismaService,
          useValue: {
            notification: { findMany, count, updateMany, create },
            user: { findUnique: findUniqueUser },
          },
        },
        { provide: MailService, useValue: { sendMail } },
        { provide: UsersService, useValue: { findByRole } },
        { provide: PushService, useValue: { sendToUser } },
      ],
    }).compile();

    service = module.get<NotificationsService>(NotificationsService);
  });

  it('createForUser dispara push.sendToUser con { notificationId, tipo, titulo, cuerpo, data }', async () => {
    create.mockResolvedValue({ id: 'n1', userId: 'u1' });

    await service.createForUser('u1', {
      tipo: 'orden.assigned',
      titulo: 'Orden asignada',
      cuerpo: 'detalle',
      data: { equipoId: 'e1' },
    });

    expect(sendToUser).toHaveBeenCalledWith('u1', {
      notificationId: 'n1',
      tipo: 'orden.assigned',
      titulo: 'Orden asignada',
      cuerpo: 'detalle',
      data: { equipoId: 'e1' },
    });
  });

  it('createForRoles dispara un push por cada destinatario del fan-out', async () => {
    findByRole.mockImplementation((role: string) =>
      role === ROLES.ADMIN
        ? Promise.resolve([{ id: 'u1', email: 'a@smi.local', name: 'A' }])
        : Promise.resolve([{ id: 'u2', email: 'b@smi.local', name: 'B' }]),
    );
    create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: `n-${data.userId as string}`, ...data }),
    );

    await service.createForRoles([ROLES.ADMIN, ROLES.SUPERVISOR], {
      tipo: 'hallazgo.created',
      titulo: 'Nuevo hallazgo',
      cuerpo: 'desc',
    });

    expect(sendToUser).toHaveBeenCalledTimes(2);
    expect(sendToUser).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ notificationId: 'n-u1' }),
    );
    expect(sendToUser).toHaveBeenCalledWith(
      'u2',
      expect.objectContaining({ notificationId: 'n-u2' }),
    );
  });

  it('un push.sendToUser que rechaza no afecta el resultado de createForUser', async () => {
    create.mockResolvedValue({ id: 'n1', userId: 'u1' });
    sendToUser.mockRejectedValue(new Error('push caído'));

    const result = await service.createForUser('u1', {
      tipo: 'orden.assigned',
      titulo: 'Orden asignada',
      cuerpo: 'detalle',
    });

    expect(result).toEqual({ id: 'n1', userId: 'u1' });
  });
});
