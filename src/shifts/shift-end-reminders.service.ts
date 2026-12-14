import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EquipmentClass } from '@prisma/client';

import { todayInBusinessTimeZone } from '../common/dates/business-time';
import {
  DOMAIN_EVENTS,
  type ShiftEndedWithOpenCardsEvent,
  type ShiftOpenCardsOverdueEvent,
} from '../common/events/domain-events';
import { PrismaService } from '../common/prisma/prisma.service';
import { formatDateOnly, hasShiftEnded, parseDateOnlyUtc } from './date-only';

/** Cada cuánto se revisa: el aviso sale a lo más 5 minutos después del cambio de turno. */
const REVISION_MS = 5 * 60 * 1000;
const PRIMERA_REVISION_MS = 60 * 1000;
/** Solo turnos de los últimos días: una tarjeta olvidada hace semanas no
 * merece un aviso nuevo el día que se despliega esto. */
const DIAS_HACIA_ATRAS = 2;
/** Cuánto después del fin del turno se insiste si los pesados siguen
 * abiertos. Da tiempo a cerrar con calma (y a que un cierre hecho sin señal
 * se envíe solo) antes de molestar al administrador. */
export const OVERDUE_AFTER_MS = 2 * 60 * 60 * 1000;

/**
 * Aviso de fin de turno: cuando termina el turno de un supervisor y le quedan
 * PESADOS abiertos, se le notifica (campana + push + correo) para que los
 * cierre. Mientras sigan abiertos, el supervisor del turno siguiente no los
 * ve en «Abrir equipo» (pedido del 13/11/2026, tras un turno nocturno que no
 * pudo registrar los equipos que el diurno dejó abiertos).
 *
 * Si pasado `OVERDUE_AFTER_MS` siguen abiertos, se insiste UNA vez más al
 * supervisor y se avisa al administrador (`openCardsEscalatedAt`): a menudo
 * el supervisor sí los cerró, pero sin señal, y el cierre sigue guardado en su
 * teléfono hasta que abra la app con internet (SEM 03/06, 14-12-2026).
 *
 * Los livianos no cuentan: quedan abiertos a propósito hasta la carga de
 * combustible. El aviso sale una sola vez por turno (`openCardsReminderSentAt`,
 * reclamado con un `updateMany` condicional para que dos instancias no
 * avisen dos veces).
 */
@Injectable()
export class ShiftEndRemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ShiftEndRemindersService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  onModuleInit(): void {
    // En los tests no corre: cada suite levantaría sus propios temporizadores.
    if (process.env.NODE_ENV === 'test') return;
    const primera = setTimeout(() => void this.run(), PRIMERA_REVISION_MS);
    const periodica = setInterval(() => void this.run(), REVISION_MS);
    primera.unref();
    periodica.unref();
    this.timers = [primera, periodica];
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearTimeout(t);
  }

  private async run(): Promise<void> {
    try {
      await this.checkEndedShifts();
      await this.checkOverdueShifts();
    } catch (error) {
      this.logger.error(
        'No se pudieron revisar los turnos terminados con equipos abiertos',
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /** Avisa los turnos terminados con pesados abiertos. Devuelve cuántos avisos salieron. */
  async checkEndedShifts(now: Date = new Date()): Promise<number> {
    const desde = desdeRevision(now);
    const turnos = await this.prisma.shift.findMany({
      where: {
        openCardsReminderSentAt: null,
        date: { gte: desde },
        cards: { some: PESADOS_ABIERTOS },
      },
      include: {
        cards: {
          where: PESADOS_ABIERTOS,
          select: { equipo: { select: { internalCode: true } } },
        },
      },
    });

    let avisados = 0;
    for (const turno of turnos) {
      const shiftDate = formatDateOnly(turno.date);
      if (!hasShiftEnded(shiftDate, turno.type, now)) continue;

      const { count } = await this.prisma.shift.updateMany({
        where: { id: turno.id, openCardsReminderSentAt: null },
        data: { openCardsReminderSentAt: now },
      });
      if (count === 0) continue;

      const equipmentCodes = codigosOrdenados(turno.cards);
      this.eventEmitter.emit(DOMAIN_EVENTS.SHIFT_ENDED_WITH_OPEN_CARDS, {
        supervisorId: turno.supervisorId,
        shiftId: turno.id,
        shiftDate,
        shiftType: turno.type,
        equipmentCodes,
      } satisfies ShiftEndedWithOpenCardsEvent);
      avisados++;
    }
    return avisados;
  }

  /**
   * Insiste en los turnos terminados hace más de `OVERDUE_AFTER_MS` que
   * siguen con pesados abiertos: al supervisor y al administrador. Devuelve
   * cuántos turnos se escalaron.
   */
  async checkOverdueShifts(now: Date = new Date()): Promise<number> {
    const turnos = await this.prisma.shift.findMany({
      where: {
        openCardsEscalatedAt: null,
        date: { gte: desdeRevision(now) },
        cards: { some: PESADOS_ABIERTOS },
      },
      include: {
        cards: {
          where: PESADOS_ABIERTOS,
          select: { equipo: { select: { internalCode: true } } },
        },
      },
    });

    // Terminó hace al menos el plazo = "ya había terminado" hace ese tiempo.
    const limite = new Date(now.getTime() - OVERDUE_AFTER_MS);
    let escalados = 0;
    for (const turno of turnos) {
      const shiftDate = formatDateOnly(turno.date);
      if (!hasShiftEnded(shiftDate, turno.type, limite)) continue;

      const { count } = await this.prisma.shift.updateMany({
        where: { id: turno.id, openCardsEscalatedAt: null },
        data: { openCardsEscalatedAt: now },
      });
      if (count === 0) continue;

      const supervisor = await this.prisma.user.findUnique({
        where: { id: turno.supervisorId },
        select: { name: true },
      });
      this.eventEmitter.emit(DOMAIN_EVENTS.SHIFT_OPEN_CARDS_OVERDUE, {
        supervisorId: turno.supervisorId,
        supervisorName: supervisor?.name?.trim() || null,
        shiftId: turno.id,
        shiftDate,
        shiftType: turno.type,
        equipmentCodes: codigosOrdenados(turno.cards),
      } satisfies ShiftOpenCardsOverdueEvent);
      escalados++;
    }
    return escalados;
  }
}

const PESADOS_ABIERTOS = {
  valorFinal: null,
  equipo: { equipmentClass: EquipmentClass.HEAVY },
};

/** Primer día de turno que se revisa: los últimos `DIAS_HACIA_ATRAS` días. */
function desdeRevision(now: Date): Date {
  const desde = parseDateOnlyUtc(todayInBusinessTimeZone(now));
  desde.setUTCDate(desde.getUTCDate() - DIAS_HACIA_ATRAS);
  return desde;
}

function codigosOrdenados(
  cards: ReadonlyArray<{ equipo: { internalCode: string } }>,
): string[] {
  return [...new Set(cards.map((c) => c.equipo.internalCode))].sort();
}
