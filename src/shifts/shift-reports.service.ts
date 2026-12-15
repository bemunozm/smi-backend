/**
 * Reporte de salida de turno: genera el
 * PDF con pdfmake, lo sube a storage privado y crea la fila `ShiftExitReport`
 * — idempotente por `dto.id` (UUID del cliente) y UN reporte por turno (los
 * reenvíos con tarjetas nuevas actualizan la fila; ver `create`), mismo estilo que
 * `ShiftsService.openCard`/`closeCard` (ver el comentario de cabecera de
 * `shifts.service.ts` sobre por qué el P2002 se maneja FUERA de la tx: acá no
 * hay `$transaction` porque el `create` de la fila es la única escritura, así
 * que no hace falta esa coreografía — un P2002 simplemente se atrapa
 * directo).
 */
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EquipmentClass, Prisma } from '@prisma/client';
import type { ShiftExitReport } from '@prisma/client';
import type { UserSession } from '@thallesp/nestjs-better-auth';

import { ROLES, sessionHasRole } from '../auth/roles';
import { ChangeLogService } from '../change-log/change-log.service';
import type { Editor } from '../change-log/change-log.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { DOMAIN_EVENTS } from '../common/events/domain-events';
import type { ShiftExitReportSentEvent } from '../common/events/domain-events';
import { ERROR_CODES } from '../common/errors/error-codes';
import { StorageService } from '../storage/storage.service';
import { resolveCapturedAt } from '../common/dates/capture-time';
import {
  assertShiftDateWithinWindow,
  formatDateOnly,
  parseDateOnlyUtc,
} from './date-only';
import { resolveNombresUsuarios } from '../terreno/common/registrado-por.util';
import { CreateShiftReportDto } from './dto/create-shift-report.dto';
import { renderPdfBuffer } from './pdf/pdf-renderer';
import {
  buildShiftExitReportDocDefinition,
  type ShiftReportCardInput,
} from './pdf/shift-report.pdf';
import {
  SHIFT_EXIT_REPORT_EMAIL_STATUS_INITIAL,
  type ShiftExitReportEmailStatus,
} from './shift-exit-report-email-status';

const CARDS_INCLUDE = {
  equipo: { select: { internalCode: true, type: true, controlUnit: true } },
} satisfies Prisma.RegistroHorometroInclude;

type CardWithEquipo = Prisma.RegistroHorometroGetPayload<{
  include: typeof CARDS_INCLUDE;
}>;

/** Una fila del registro de reportes de salida (`GET /api/shift-reports`). */
export interface ShiftReportListItem {
  id: string;
  /** `YYYY-MM-DD` del turno reportado. */
  shiftDate: string;
  /** DIURNO | NOCTURNO. */
  shiftType: string;
  /** Nombre del supervisor del turno — null si la cuenta ya no existe. */
  supervisor: string | null;
  cardCount: number;
  /** PENDING | SENT | FAILED | SKIPPED. */
  emailStatus: string;
  fileName: string;
  createdAt: string;
  /** Última actualización del reporte (reenvío con tarjetas nuevas). */
  updatedAt: string;
  /** Cantidad de envíos fusionados en este reporte (1 = sin actualizar). */
  sendCount: number;
}

/** Resultado de la tx de `create`: la fila, el evento a emitir tras el commit
 * (null = replay / sin tarjetas nuevas) y el PDF anterior a borrar. */
interface CreateOutcome {
  report: ShiftExitReport;
  event: { updated: boolean } | null;
  replacedFileKey?: string;
}

export interface ShiftReportResponse {
  id: string;
  shiftId: string;
  fileName: string;
  cardCount: number;
  requestedAt: Date;
  createdAt: Date;
  updatedAt: Date;
  sendCount: number;
  emailStatus: ShiftExitReportEmailStatus;
  /** Ids de `cardIds` que llegaron en la request pero NO se encontraron para
   * este turno (offline: pueden estar encoladas en el outbox del
   * dispositivo). El PDF se genera igual con las que SÍ se encontraron. */
  missingCardIds: string[];
  /** `created` = primer reporte del turno; `updated` = se regeneró el PDF con
   * tarjetas nuevas; `unchanged` = replay idempotente o sin tarjetas nuevas.
   * No se persiste. */
  outcome: ShiftReportOutcome;
}

export type ShiftReportOutcome = 'created' | 'updated' | 'unchanged';

/** Adjunto de correo del reporte de salida — `NotificationsListener` lo pide
 * por `reportId` en vez de leer storage directamente: el listener no debe
 * conocer cómo se guarda un `ShiftExitReport`. */
export interface ShiftReportAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

// Sin tope de reportes por ventana: ya no se crean filas por envío. Una
// regeneración (PDF + correo) solo ocurre si el envío trae tarjetas NUEVAS
// del turno, y esas tarjetas las crea el supervisor autenticado (un loop que
// reenvía lo mismo cae en «sin tarjetas nuevas» y no genera nada).

// El nombre del supervisor (`session.user.name`) viaja sin más validación
// que la de Better Auth hacia el PDF y el asunto/cuerpo del correo — un
// nombre absurdamente largo podría deformar el
// layout del PDF o el asunto del correo. 120 (no un valor más chico): mismo
// tope que `CreateUserDto.name`/`CreateOperatorDto.name`.
const SUPERVISOR_NAME_MAX_LENGTH = 120;

const SUBMISSION_IDS_MAX = 50;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function buildFileName(shiftDate: string, shiftType: string): string {
  return `reporte-salida-${shiftDate}-${shiftType.toLowerCase()}.pdf`;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/**
 * Tarjetas que entran en el reporte de salida: los PESADOS del turno. Las
 * camionetas no «salen» por turno (quedan abiertas hasta la carga de
 * combustible) y no van al reporte (decisión del 13/11/2026; antes entraban
 * las que el supervisor cerraba en su turno, y eso le pedía avisar a la
 * administración sin tener ningún pesado abierto).
 */
function reportCardsWhere(
  shiftId: string,
  cardIds: readonly string[],
): Prisma.RegistroHorometroWhereInput {
  return {
    id: { in: [...cardIds] },
    shiftId,
    equipo: { equipmentClass: EquipmentClass.HEAVY },
  };
}

@Injectable()
export class ShiftReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly eventEmitter: EventEmitter2,
    private readonly changeLog: ChangeLogService,
  ) {}

  async create(
    dto: CreateShiftReportDto,
    session: UserSession,
  ): Promise<ShiftReportResponse> {
    const now = new Date();
    const { at: requestedAt } = resolveCapturedAt(dto.requestedAt, now);

    const existing = await this.findBySubmissionId(this.prisma, dto.id);
    if (existing) {
      // Reintento de la MISMA request (offline) — se devuelve tal cual, SIN
      // generar un PDF nuevo ni emitir el evento de nuevo, y SIN pasar por
      // la ventana de fechas de abajo (un replay legítimo puede llegar días
      // después del turno original).
      return this.replay(existing, dto, session);
    }

    // Ventana razonable de `shiftDate` — DESPUÉS del replay (ver comentario
    // de arriba), sobre una request que SÍ puede crear/actualizar un reporte.
    assertShiftDateWithinWindow(dto.shiftDate, now);

    const shift = await this.prisma.shift.findUnique({
      where: {
        supervisorId_date_type: {
          // El turno SIEMPRE es el propio del usuario de la sesión, aun para
          // ADMIN, para mantenerlo simple.
          supervisorId: session.user.id,
          date: parseDateOnlyUtc(dto.shiftDate),
          type: dto.shiftType,
        },
      },
    });
    if (!shift) {
      throw new NotFoundException({
        message: 'No hay un turno abierto para esa fecha y tipo',
        code: ERROR_CODES.SHIFT_NOT_FOUND,
      });
    }

    const cards = await this.prisma.registroHorometro.findMany({
      where: reportCardsWhere(shift.id, dto.cardIds),
      include: CARDS_INCLUDE,
      orderBy: { equipo: { internalCode: 'asc' } },
    });
    if (cards.length === 0) {
      throw new ConflictException({
        message: 'Ninguna de las tarjetas indicadas pertenece a este turno',
        code: ERROR_CODES.NO_CARDS,
      });
    }

    const foundIds = new Set(cards.map((card) => card.id));
    const missingCardIds = dto.cardIds.filter((id) => !foundIds.has(id));

    // `session.user.name` viaja sin más límite que el de Better Auth hacia
    // el PDF y hacia el asunto/cuerpo del correo (vía el evento de abajo) —
    // se trunca UNA vez acá y se reusa en ambos
    // destinos, en vez de truncar cada uno por separado.
    const supervisorName = truncate(
      session.user.name,
      SUPERVISOR_NAME_MAX_LENGTH,
    );

    // Archivos subidos dentro de la tx: si la tx falla se borran (best-effort).
    const uploadedKeys: string[] = [];
    let outcome: CreateOutcome;
    try {
      outcome = await this.prisma.$transaction(
        (tx) =>
          this.createOrUpdateLocked(tx, {
            dto,
            session,
            shiftId: shift.id,
            cards,
            now,
            requestedAt,
            supervisorName,
            uploadedKeys,
          }),
        // El lock se mantiene durante el PDF + la subida (ver docstring de
        // `createOrUpdateLocked`): se amplía el timeout por defecto (5 s).
        { maxWait: 10_000, timeout: 45_000 },
      );
    } catch (error: unknown) {
      await Promise.all(
        uploadedKeys.map((key) => this.storage.deleteBestEffort(key)),
      );

      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // Carrera: otra request con el MISMO id (en otro turno, ya que dentro
        // del mismo turno el lock las serializa) ya ganó. Se relee y se
        // devuelve tal cual, o 409 si resulta ser de otro usuario.
        const race = await this.findBySubmissionId(this.prisma, dto.id);
        if (race) return this.replay(race, dto, session);
      }
      throw error;
    }

    // DESPUÉS del commit — nunca antes: un
    // fallo del listener (correo/notificación) no debe poder impedir que la
    // fila ya persistida se devuelva al cliente.
    const { report, event, replacedFileKey } = outcome;
    if (replacedFileKey) {
      await this.storage.deleteBestEffort(replacedFileKey);
    }
    if (event) {
      this.eventEmitter.emit(DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT, {
        reportId: report.id,
        shiftId: report.shiftId,
        fileKey: report.fileKey,
        fileName: report.fileName,
        cardCount: report.cardCount,
        supervisorName,
        shiftDate: dto.shiftDate,
        shiftType: dto.shiftType,
        updated: event.updated,
      } satisfies ShiftExitReportSentEvent);
    }

    return this.shape(
      report,
      missingCardIds,
      !event ? 'unchanged' : event.updated ? 'updated' : 'created',
    );
  }

  /**
   * Decisión crear-vs-actualizar BAJO el lock del turno. Se toma
   * `pg_advisory_xact_lock(hashtext(shiftId))` al inicio de la tx: dos envíos
   * concurrentes del mismo turno se serializan y el segundo ve la fila del
   * primero (nunca dos filas). Elección de diseño: el lock cubre TAMBIÉN la
   * generación del PDF y la subida (en vez de «reservar → PDF → actualizar»),
   * porque reservar exigiría una fila a medio construir visible para el
   * listado y para `getAttachment`. Costo: una conexión y el lock retenidos
   * unos segundos (PDF + PUT al bucket) por turno — el volumen es de un
   * reporte por supervisor y turno, y el lock es POR TURNO, así que no
   * bloquea a nadie más; la tx tiene timeout de 45 s como tope.
   */
  private async createOrUpdateLocked(
    tx: Prisma.TransactionClient,
    input: {
      dto: CreateShiftReportDto;
      session: UserSession;
      shiftId: string;
      cards: CardWithEquipo[];
      now: Date;
      requestedAt: Date;
      supervisorName: string;
      uploadedKeys: string[];
    },
  ): Promise<CreateOutcome> {
    const { dto, session, shiftId, cards, requestedAt } = input;

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${shiftId}))`;

    // Re-chequeo de idempotencia YA bajo el lock: un envío concurrente con el
    // mismo id pudo haber terminado mientras esperábamos.
    const again = await this.findBySubmissionId(tx, dto.id);
    if (again) {
      return { report: this.assertOwner(again, session), event: null };
    }

    const canonical = await tx.shiftExitReport.findFirst({
      where: { shiftId },
      orderBy: [{ requestedAt: 'desc' }, { createdAt: 'desc' }],
    });

    if (!canonical) {
      const report = await this.renderAndStore(tx, input, cards, {
        mode: 'create',
      });
      return { report, event: { updated: false } };
    }

    // Base = tarjetas que ya cubría el canónico. Con `cardIds` guardado se
    // usa esa lista (cubre tarjetas de turnos pasados cargadas tarde, cuya
    // `fecha` queda antes de `requestedAt`); en filas legadas (cardIds vacío)
    // se aproxima con las pesadas del turno con `fecha <= requestedAt`.
    const base = await tx.registroHorometro.findMany({
      where:
        canonical.cardIds.length > 0
          ? {
              id: { in: canonical.cardIds },
              shiftId,
              equipo: { equipmentClass: EquipmentClass.HEAVY },
            }
          : {
              shiftId,
              equipo: { equipmentClass: EquipmentClass.HEAVY },
              fecha: { lte: canonical.requestedAt },
            },
      include: CARDS_INCLUDE,
    });
    const baseIds = new Set(
      canonical.cardIds.length > 0 ? canonical.cardIds : base.map((c) => c.id),
    );
    if (cards.every((card) => baseIds.has(card.id))) {
      // Nada que reportar: se devuelve el canónico tal cual (sin PDF, sin
      // evento y SIN escribir): un reintento con este mismo id vuelve a caer
      // en esta rama, así que no hace falta recordar el id.
      return { report: canonical, event: null };
    }

    const union = new Map<string, CardWithEquipo>();
    for (const card of [...base, ...cards]) union.set(card.id, card);
    const allCards = [...union.values()].sort((a, b) =>
      a.equipo.internalCode.localeCompare(b.equipo.internalCode),
    );

    const report = await this.renderAndStore(tx, input, allCards, {
      mode: 'update',
      canonical,
      // Nunca retroceder: un reenvío offline viejo no debe «des-incluir»
      // tarjetas que el canónico ya cubría.
      requestedAt:
        requestedAt > canonical.requestedAt
          ? requestedAt
          : canonical.requestedAt,
    });
    return {
      report,
      event: { updated: true },
      replacedFileKey: canonical.fileKey,
    };
  }

  /** Genera el PDF, lo sube y crea/actualiza la fila (dentro de la tx). */
  private async renderAndStore(
    tx: Prisma.TransactionClient,
    input: {
      dto: CreateShiftReportDto;
      session: UserSession;
      shiftId: string;
      now: Date;
      requestedAt: Date;
      supervisorName: string;
      uploadedKeys: string[];
    },
    cards: CardWithEquipo[],
    mode:
      | { mode: 'create' }
      | { mode: 'update'; canonical: ShiftExitReport; requestedAt: Date },
  ): Promise<ShiftExitReport> {
    const { dto, session, shiftId, now, supervisorName } = input;
    const requestedAt =
      mode.mode === 'update' ? mode.requestedAt : input.requestedAt;

    const buffer = await renderPdfBuffer(
      buildShiftExitReportDocDefinition({
        shiftDate: dto.shiftDate,
        shiftType: dto.shiftType,
        supervisorName,
        generatedAt: now,
        requestedAt,
        cards: cards.map((card) => this.toCardInput(card)),
      }),
    );

    const fileName = buildFileName(dto.shiftDate, dto.shiftType);
    const fileKey = await this.storage.putServerFile(
      'shift-exit-report',
      buffer,
      { id: dto.id, date: now },
    );
    input.uploadedKeys.push(fileKey);

    if (mode.mode === 'create') {
      return tx.shiftExitReport.create({
        data: {
          id: dto.id,
          shiftId,
          fileKey,
          fileName,
          cardCount: cards.length,
          cardIds: cards.map((card) => card.id),
          requestedAt,
          createdById: session.user.id,
          emailStatus: SHIFT_EXIT_REPORT_EMAIL_STATUS_INITIAL,
        },
      });
    }
    return tx.shiftExitReport.update({
      where: { id: mode.canonical.id },
      data: {
        fileKey,
        fileName,
        cardCount: cards.length,
        cardIds: cards.map((card) => card.id),
        requestedAt,
        sendCount: { increment: 1 },
        // Solo los últimos N ids: acota el array en turnos con muchos reenvíos.
        submissionIds: [...mode.canonical.submissionIds, dto.id].slice(
          -SUBMISSION_IDS_MAX,
        ),
        emailStatus: SHIFT_EXIT_REPORT_EMAIL_STATUS_INITIAL,
        notifiedAt: null,
      },
    });
  }

  /** Fila cuyo id, o cuyos `submissionIds`, contienen el id de cliente. */
  private findBySubmissionId(
    client: Prisma.TransactionClient | PrismaService,
    id: string,
  ) {
    return client.shiftExitReport.findFirst({
      where: { OR: [{ id }, { submissionIds: { has: id } }] },
      omit: { createdById: false },
    });
  }

  private assertOwner<T extends { createdById: string }>(
    report: T,
    session: UserSession,
  ): T {
    if (report.createdById !== session.user.id) {
      throw new ConflictException({
        message: 'Ya existe un reporte con ese id de otro supervisor',
        code: ERROR_CODES.ID_CONFLICT,
      });
    }
    return report;
  }

  private async replay(
    existing: ShiftExitReport,
    dto: CreateShiftReportDto,
    session: UserSession,
  ): Promise<ShiftReportResponse> {
    this.assertOwner(existing, session);
    return this.shape(
      existing,
      await this.computeMissingCardIds(existing.shiftId, dto.cardIds),
      'unchanged',
    );
  }

  /**
   * `GET /api/shift-reports` — el registro de reportes de salida para el
   * administrador: cada fila con la fecha y el turno del `Shift`, el nombre
   * del supervisor (soft ref resuelta en UN query) y el estado del correo.
   * El PDF se descarga aparte por `GET /:id/file` (URL firmada).
   */
  async list(): Promise<ShiftReportListItem[]> {
    const reportes = await this.prisma.shiftExitReport.findMany({
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        cardCount: true,
        emailStatus: true,
        fileName: true,
        createdAt: true,
        updatedAt: true,
        sendCount: true,
        shift: { select: { date: true, type: true, supervisorId: true } },
      },
    });

    const nombres = await resolveNombresUsuarios(
      this.prisma,
      reportes.map((reporte) => reporte.shift.supervisorId),
    );

    return reportes.map((reporte) => ({
      id: reporte.id,
      shiftDate: formatDateOnly(reporte.shift.date),
      shiftType: reporte.shift.type,
      supervisor: nombres.get(reporte.shift.supervisorId) ?? null,
      cardCount: reporte.cardCount,
      emailStatus: reporte.emailStatus,
      fileName: reporte.fileName,
      createdAt: reporte.createdAt.toISOString(),
      updatedAt: reporte.updatedAt.toISOString(),
      sendCount: reporte.sendCount,
    }));
  }

  /**
   * `DELETE /api/shift-reports/:id` — solo el administrador (ver controller).
   * Para limpiar envíos duplicados de un supervisor. El resumen queda en el
   * historial de cambios (`ChangeLog` DELETE) en la misma transacción que el
   * borrado, mismo criterio que `ReporteDiarioService.remove`; el PDF se
   * borra del bucket DESPUÉS del commit y sin bloquear (si falla queda
   * huérfano, nunca una fila apuntando a un archivo que ya no existe).
   * Las tarjetas del turno no se tocan: el reporte solo las resume.
   */
  async remove(id: string, editor: Editor): Promise<void> {
    const report = await this.prisma.shiftExitReport.findUnique({
      where: { id },
      include: {
        shift: { select: { date: true, type: true, supervisorId: true } },
      },
    });
    if (!report) throw new NotFoundException('Reporte no encontrado');

    const nombres = await resolveNombresUsuarios(this.prisma, [
      report.shift.supervisorId,
    ]);
    const borrado = (field: string, label: string, before: string) => ({
      field,
      label,
      before,
      after: '—',
    });
    const cambios = [
      // `date` es @db.Date (UTC medianoche): se formatea en UTC para no
      // retroceder un día al convertir a la zona de negocio.
      borrado(
        'shiftDate',
        'Turno reportado',
        report.shift.date.toLocaleDateString('es-CL', { timeZone: 'UTC' }),
      ),
      borrado('shiftType', 'Turno', report.shift.type),
      borrado(
        'supervisor',
        'Supervisor',
        nombres.get(report.shift.supervisorId) ?? '—',
      ),
      borrado('cardCount', 'Equipos', String(report.cardCount)),
      borrado(
        'createdAt',
        'Enviado',
        report.createdAt.toLocaleString('es-CL', {
          timeZone: 'America/Santiago',
        }),
      ),
    ];

    await this.prisma.$transaction(async (tx) => {
      await this.changeLog.record(
        tx,
        'shift_exit_report',
        id,
        editor,
        cambios,
        'DELETE',
      );
      await tx.shiftExitReport.delete({ where: { id } });
      // La notificación «reporte de salida» abre ESTE PDF: si se queda, al
      // tocarla el administrador cae en un 404 crudo («Reporte no
      // encontrado»). Se borra con el reporte.
      await tx.notification.deleteMany({
        where: {
          tipo: DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
          data: { path: ['reportId'], equals: id },
        },
      });
    });
    await this.storage.deleteBestEffort(report.fileKey);
  }

  /** El turno de un reporte (`GET /shift-reports/:id/cards`); 404 si no existe. */
  async shiftIdOf(id: string): Promise<string> {
    const report = await this.prisma.shiftExitReport.findUnique({
      where: { id },
      select: { shiftId: true },
    });
    if (!report) {
      throw new NotFoundException('Reporte no encontrado');
    }
    return report.shiftId;
  }

  /**
   * `GET /api/shift-reports/:id/file` — URL firmada RECIÉN generada (mismo
   * patrón que `EquipmentDocumentService.getSignedFileUrl`). ADMIN, SECRETARIA
   * o el creador del reporte; cualquier otro → 403 `NOT_OWNER`.
   */
  async getSignedFileUrl(id: string, session: UserSession): Promise<string> {
    const report = await this.prisma.shiftExitReport.findUnique({
      where: { id },
      omit: { createdById: false },
    });
    if (!report) {
      throw new NotFoundException('Reporte no encontrado');
    }

    const veTodos =
      sessionHasRole(session.user.role, ROLES.ADMIN) ||
      sessionHasRole(session.user.role, ROLES.SECRETARIA);
    if (report.createdById !== session.user.id && !veTodos) {
      throw new ForbiddenException({
        message: 'No puedes descargar el reporte de otro supervisor',
        code: ERROR_CODES.NOT_OWNER,
      });
    }

    return this.storage.sign(report.fileKey, { fileName: report.fileName });
  }

  /**
   * Actualiza `emailStatus`/`notifiedAt` tras procesar `shift.exit-report` —
   * único punto de escritura de esta columna, para que `NotificationsListener`
   * no dependa de Prisma directamente sobre un modelo que no le pertenece.
   * Solo transiciona desde el `'PENDING'` inicial: si el evento se
   * reprocesara (redelivery) no debe pisar un estado terminal ya guardado.
   */
  async markEmailStatus(
    reportId: string,
    status: ShiftExitReportEmailStatus,
    fileKey: string,
  ): Promise<void> {
    await this.prisma.shiftExitReport.updateMany({
      where: {
        id: reportId,
        // Solo si la fila sigue en el ciclo de ESTE envío: si el reporte se
        // actualizó mientras tanto (fileKey nuevo, PENDING nuevo), un envío
        // previo en vuelo no debe pisar el estado del ciclo nuevo.
        fileKey,
        emailStatus: SHIFT_EXIT_REPORT_EMAIL_STATUS_INITIAL,
      },
      data: { emailStatus: status, notifiedAt: new Date() },
    });
  }

  /**
   * Adjunto de correo del reporte: `NotificationsListener` no inyecta
   * `StorageService` para bajar el PDF — se lo pide a este service, dueño de
   * `ShiftExitReport` y de su `fileKey`.
   */
  async getAttachment(reportId: string): Promise<ShiftReportAttachment> {
    const report = await this.prisma.shiftExitReport.findUnique({
      where: { id: reportId },
    });
    if (!report) {
      throw new NotFoundException('Reporte no encontrado');
    }

    const content = await this.storage.getObjectBuffer(report.fileKey);
    return {
      filename: report.fileName,
      content,
      contentType: 'application/pdf',
    };
  }

  private toCardInput(card: CardWithEquipo): ShiftReportCardInput {
    return {
      equipoInternalCode: card.equipo.internalCode,
      equipoType: card.equipo.type,
      // Los livianos van sin operador (los maneja el supervisor).
      operatorName: card.operador || '—',
      unit: card.equipo.controlUnit === 'KM' ? 'km' : 'h',
      valorInicial: card.valorInicial,
      valorFinal: card.valorFinal,
      horasMaquina:
        card.valorFinal !== null
          ? round2(card.valorFinal - card.valorInicial)
          : null,
      fuelLiters: card.fuelLiters,
      adBlue: card.adBlue,
      adBlueLiters: card.adBlueLiters,
      observaciones: card.observaciones,
      noFuelReason: card.fuelLiters ? null : card.noFuelReason,
    };
  }

  private async computeMissingCardIds(
    shiftId: string,
    cardIds: readonly string[],
  ): Promise<string[]> {
    const found = await this.prisma.registroHorometro.findMany({
      where: reportCardsWhere(shiftId, cardIds),
      select: { id: true },
    });
    const foundIds = new Set(found.map((card) => card.id));
    return cardIds.filter((id) => !foundIds.has(id));
  }

  private shape(
    report: {
      id: string;
      shiftId: string;
      fileName: string;
      cardCount: number;
      requestedAt: Date;
      createdAt: Date;
      updatedAt: Date;
      sendCount: number;
      emailStatus: string;
    },
    missingCardIds: string[],
    outcome: ShiftReportOutcome,
  ): ShiftReportResponse {
    return {
      id: report.id,
      shiftId: report.shiftId,
      fileName: report.fileName,
      cardCount: report.cardCount,
      requestedAt: report.requestedAt,
      createdAt: report.createdAt,
      updatedAt: report.updatedAt,
      sendCount: report.sendCount,
      // La columna Prisma es `String` (ver `shift-exit-report-email-status.ts`);
      // este service es el ÚNICO que la escribe (`create`/`markEmailStatus`),
      // siempre con uno de los 4 valores del union, así que el cast es seguro
      // por construcción — no un `any` disfrazado.
      emailStatus: report.emailStatus as ShiftExitReportEmailStatus,
      missingCardIds,
      outcome,
    };
  }
}
