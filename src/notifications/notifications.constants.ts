/**
 * Mapa evento de dominio → plantilla de notificación (título/cuerpo) + roles
 * destino. Un solo lugar para que agregar/editar el texto de una
 * notificación no obligue a tocar `notifications.listener.ts`.
 */
import { ROLES } from '../auth/roles';
import type { Role } from '../auth/roles';
import type {
  HallazgoCreatedEvent,
  ItemLowStockEvent,
  OrdenAssignedEvent,
  OrdenCompletedEvent,
  ChecklistReviewedEvent,
  DocumentExpiringEvent,
  LightServiceDueEvent,
  PreventiveServiceDueEvent,
  ChecklistSubmittedEvent,
  RecordEditedEvent,
  ShiftEndedWithOpenCardsEvent,
  ShiftOpenCardsOverdueEvent,
  ShiftExitReportSentEvent,
  FuelLoadedEvent,
} from '../common/events/domain-events';
import { formatNumber } from '../common/format/number';
import { DOMAIN_EVENTS } from '../common/events/domain-events';

export interface NotificationTemplate {
  tipo: string;
  titulo: string;
  cuerpo: string;
}

/**
 * `hallazgo.created` → MANTENEDOR + ADMIN.
 *
 * La alerta va directo a quienes reparan y al administrador. El supervisor es quien registra el hallazgo en terreno, así
 * que avisarle a él —y a los demás supervisores— no acercaba la falla a nadie
 * que la pueda resolver.
 */
export const HALLAZGO_CREATED_ROLES: readonly Role[] = [
  ROLES.MANTENEDOR,
  ROLES.ADMIN,
];

/** Un hallazgo de ZONA no tiene máquina para el taller: lo ve el administrador. */
export const HALLAZGO_ZONA_CREATED_ROLES: readonly Role[] = [ROLES.ADMIN];

const PRIORIDAD_HALLAZGO: Record<string, string> = {
  BAJA: 'baja',
  MEDIA: 'media',
  ALTA: 'alta',
  CRITICA: 'crítica',
};

/**
 * El título dice la prioridad y la máquina: es lo que el mantenedor necesita
 * para decidir si sale ahora, y lo que se lee en el asunto del correo sin
 * abrirlo.
 */
export function buildHallazgoCreatedTemplate(
  event: HallazgoCreatedEvent,
): NotificationTemplate {
  const prioridad = PRIORIDAD_HALLAZGO[event.prioridad] ?? event.prioridad;
  if (event.tipo === 'ZONA') {
    return {
      tipo: DOMAIN_EVENTS.HALLAZGO_CREATED,
      titulo: `Hallazgo de zona de prioridad ${prioridad}${event.zona ? ` en ${event.zona}` : ''}`,
      cuerpo: event.descripcion,
    };
  }
  const equipo = event.equipoCodigo ? ` en ${event.equipoCodigo}` : '';
  return {
    tipo: DOMAIN_EVENTS.HALLAZGO_CREATED,
    titulo: `Hallazgo de prioridad ${prioridad}${equipo}`,
    cuerpo: event.descripcion,
  };
}

/**
 * `orden.assigned` → el `asignadoId` (si viene) recibe `createForUser` +
 * SUPERVISOR recibe `createForRoles`. Ver `notifications.listener.ts`.
 */
export const ORDEN_ASSIGNED_ROLES: readonly Role[] = [ROLES.SUPERVISOR];

export function buildOrdenAssignedTemplate(
  event: OrdenAssignedEvent,
): NotificationTemplate {
  return {
    tipo: DOMAIN_EVENTS.ORDEN_ASSIGNED,
    titulo: 'Orden de trabajo asignada',
    cuerpo: `Se te asignó la orden "${event.titulo}"`,
  };
}

/** `orden.completed` → SUPERVISOR + ADMIN. */
export const ORDEN_COMPLETED_ROLES: readonly Role[] = [
  ROLES.SUPERVISOR,
  ROLES.ADMIN,
];

export function buildOrdenCompletedTemplate(
  event: OrdenCompletedEvent,
): NotificationTemplate {
  return {
    tipo: DOMAIN_EVENTS.ORDEN_COMPLETED,
    titulo: 'Orden de trabajo completada',
    cuerpo: `La orden "${event.titulo}" fue completada`,
  };
}

/** `insumo.low-stock` → ADMIN + SUPERVISOR. */
export const ITEM_LOW_STOCK_ROLES: readonly Role[] = [
  ROLES.ADMIN,
  ROLES.SUPERVISOR,
];

export function buildItemLowStockTemplate(
  event: ItemLowStockEvent,
): NotificationTemplate {
  return {
    tipo: DOMAIN_EVENTS.ITEM_LOW_STOCK,
    titulo: `Stock bajo: ${event.itemName}`,
    // La bodega va en el cuerpo porque es lo que vuelve accionable el aviso:
    // sin ella, quien lo lee no sabe si le toca a él reponer.
    cuerpo: `Quedan ${formatNumber(event.quantity)} en ${event.branchName} (mínimo ${formatNumber(event.minimumQuantity)})`,
  };
}

/** «turno nocturno del 13-12-2026». */
function turnoDelDia(shiftType: string, shiftDate: string): string {
  const turnoLegible = shiftType === 'DIURNO' ? 'diurno' : 'nocturno';
  const [anio, mes, dia] = shiftDate.split('-');
  return `turno ${turnoLegible} del ${dia}-${mes}-${anio}`;
}

/** El servidor no distingue «no lo cerró» de «lo cerró sin señal y el cierre
 * sigue en su teléfono»: el aviso cubre los dos casos. */
const SI_YA_LOS_CERRASTE =
  'Si ya los cerraste sin señal, abre la app con internet y espera a que diga «Todo sincronizado»: el cierre sigue guardado en tu teléfono.';

/** `shift.open-cards` → solo al supervisor dueño del turno (`createForUser`). */
export function buildShiftEndedWithOpenCardsTemplate(
  event: ShiftEndedWithOpenCardsEvent,
): NotificationTemplate {
  const codigos = event.equipmentCodes.join(', ');
  const cuantos =
    event.equipmentCodes.length === 1
      ? `Te quedó abierto ${codigos}`
      : `Te quedaron abiertos ${event.equipmentCodes.length} equipos (${codigos})`;
  return {
    tipo: DOMAIN_EVENTS.SHIFT_ENDED_WITH_OPEN_CARDS,
    titulo:
      event.equipmentCodes.length === 1
        ? 'Terminó tu turno con un equipo abierto'
        : 'Terminó tu turno con equipos abiertos',
    cuerpo:
      `${cuantos} del ${turnoDelDia(event.shiftType, event.shiftDate)}. ` +
      'Ciérralos con el horómetro final: mientras sigan abiertos, el turno siguiente no los puede registrar. ' +
      SI_YA_LOS_CERRASTE,
  };
}

/** Segundo aviso al supervisor: mismo `tipo` que el primero (misma pantalla
 * al tocarlo), con el texto de que ya pasaron horas. */
export function buildShiftOpenCardsOverdueSupervisorTemplate(
  event: ShiftOpenCardsOverdueEvent,
): NotificationTemplate {
  const codigos = event.equipmentCodes.join(', ');
  return {
    tipo: DOMAIN_EVENTS.SHIFT_ENDED_WITH_OPEN_CARDS,
    titulo:
      event.equipmentCodes.length === 1
        ? 'Sigue abierto un equipo de tu turno'
        : 'Siguen abiertos equipos de tu turno',
    cuerpo:
      `${codigos} del ${turnoDelDia(event.shiftType, event.shiftDate)} ` +
      `${event.equipmentCodes.length === 1 ? 'sigue abierto' : 'siguen abiertos'} en el sistema y el turno siguiente no los puede usar. ` +
      SI_YA_LOS_CERRASTE,
  };
}

/** `shift.open-cards-overdue` → al administrador: pesados de un turno que
 * terminó hace horas siguen abiertos. Solo in-app + push (sin correo). */
export const SHIFT_OPEN_CARDS_OVERDUE_ROLES: readonly Role[] = [ROLES.ADMIN];

export function buildShiftOpenCardsOverdueAdminTemplate(
  event: ShiftOpenCardsOverdueEvent,
): NotificationTemplate {
  const codigos = event.equipmentCodes.join(', ');
  const quien = event.supervisorName ?? 'el supervisor';
  return {
    tipo: DOMAIN_EVENTS.SHIFT_OPEN_CARDS_OVERDUE,
    titulo:
      event.equipmentCodes.length === 1
        ? `${codigos} sigue abierto a nombre de ${quien}`
        : `${event.equipmentCodes.length} equipos siguen abiertos a nombre de ${quien}`,
    cuerpo:
      `${codigos} del ${turnoDelDia(event.shiftType, event.shiftDate)} ` +
      `${event.equipmentCodes.length === 1 ? 'sigue abierto' : 'siguen abiertos'}: el turno siguiente no los puede registrar. ` +
      `Puede que ${quien} los haya cerrado sin señal y el cierre siga en su teléfono: pídele que abra la app con internet. ` +
      'Si no los cerró, puedes cerrarlos desde Flota.',
  };
}

/**
 * `fuel.loaded` → ADMIN (menos quien la registró, si es administrador): cada
 * carga de combustible de una camioneta, con la tarjeta abierta o al
 * cerrarla. Solo in-app + Web Push, sin correo: es un aviso frecuente.
 */
export const FUEL_LOADED_ROLES: readonly Role[] = [ROLES.ADMIN];

const ROL_LEGIBLE: Record<string, string> = {
  ADMIN: 'Administrador',
  SUPERVISOR: 'Supervisor',
  MANTENEDOR: 'Mantenedor',
  SECRETARIA: 'Secretaria',
  PREVENCIONISTA: 'Prevencionista',
};

/** «Carga de combustible · MB-008» / «42,5 L a 22.037 km · Supervisor Jorge SMI · tarjeta abierta». */
export function buildFuelLoadedTemplate(
  event: FuelLoadedEvent,
): NotificationTemplate {
  const rol = event.actorRole ? ROL_LEGIBLE[event.actorRole] : undefined;
  const quien = rol ? `${rol} ${event.actorName}` : event.actorName;
  const momento =
    event.origin === 'CIERRE' ? 'al cerrar la tarjeta' : 'tarjeta abierta';
  return {
    tipo: DOMAIN_EVENTS.FUEL_LOADED,
    titulo: `Carga de combustible · ${event.equipmentCode}`,
    cuerpo: `${formatNumber(event.liters)} L a ${formatNumber(event.reading)} ${event.unit} · ${quien} · ${momento}`,
  };
}

/** `shift.exit-report` → solo ADMIN. */
export const SHIFT_EXIT_REPORT_ROLES: readonly Role[] = [ROLES.ADMIN];

function pluralizeEquipo(cardCount: number): string {
  return cardCount === 1 ? '1 equipo' : `${cardCount} equipos`;
}

const MESES_CORTOS = [
  'ene',
  'feb',
  'mar',
  'abr',
  'may',
  'jun',
  'jul',
  'ago',
  'sep',
  'oct',
  'nov',
  'dic',
] as const;

/** `2026-12-09` → `09-dic` (si el formato no calza, se devuelve tal cual). */
function formatShortDate(shiftDate: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(shiftDate);
  const month = match ? MESES_CORTOS[Number(match[1]) - 1] : undefined;
  return match && month ? `${match[2]}-${month}` : shiftDate;
}

export function buildShiftExitReportSentTemplate(
  event: ShiftExitReportSentEvent,
): NotificationTemplate {
  if (event.updated) {
    const turno = event.shiftType === 'DIURNO' ? 'Diurno' : 'Nocturno';
    const turnoLegibleActualizado = turno.toLowerCase();
    return {
      tipo: DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
      titulo: `Reporte de salida actualizado: ${event.supervisorName} · ${formatShortDate(event.shiftDate)} ${turno} · ${pluralizeEquipo(event.cardCount)}`,
      cuerpo:
        `${event.supervisorName} actualizó el reporte de salida del turno ${turnoLegibleActualizado} ` +
        `del ${event.shiftDate}: ahora incluye ${pluralizeEquipo(event.cardCount)}.`,
    };
  }
  const turnoLegible = event.shiftType === 'DIURNO' ? 'diurno' : 'nocturno';
  return {
    tipo: DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT,
    titulo: `Reporte de salida de turno — ${event.supervisorName}`,
    cuerpo:
      `${event.supervisorName} envió el reporte de salida del turno ${turnoLegible} ` +
      `del ${event.shiftDate} con ${pluralizeEquipo(event.cardCount)}.`,
  };
}

/**
 * `record.edited` → ADMIN: editar un registro enviado no
 * pide autorización, pero el administrador se entera de cada cambio.
 */
export const RECORD_EDITED_ROLES: readonly Role[] = [ROLES.ADMIN];

/**
 * El cuerpo lista cada dato con su antes y su después, una línea por dato:
 * el administrador tiene que poder juzgar el cambio desde el aviso o el
 * correo, sin entrar al sistema a buscar qué había antes.
 */
export function buildRecordEditedTemplate(
  event: RecordEditedEvent,
): NotificationTemplate {
  return {
    tipo: DOMAIN_EVENTS.RECORD_EDITED,
    titulo: `${event.editedBy} ${event.deleted ? 'eliminó' : 'modificó'} ${event.entityArticle} ${event.entityLabel}`,
    cuerpo: event.changes
      .map((c) => `${c.label}: ${c.before} → ${c.after}`)
      .join('\n'),
  };
}

/**
 * `checklist.submitted` → SUPERVISOR: el mantenedor envió el chequeo diario
 * de un equipo y queda por validar (Módulo 3). El equipo no se libera para el
 * operador hasta que el supervisor lo acepte.
 */
export const CHECKLIST_SUBMITTED_ROLES: readonly Role[] = [ROLES.SUPERVISOR];

export function buildChecklistSubmittedTemplate(
  event: ChecklistSubmittedEvent,
): NotificationTemplate {
  return {
    tipo: DOMAIN_EVENTS.CHECKLIST_SUBMITTED,
    titulo:
      event.submission > 1
        ? `Chequeo de ${event.equipmentCode} corregido, por validar`
        : `Chequeo de ${event.equipmentCode} por validar`,
    cuerpo:
      `${event.mechanicName} envió el chequeo diario del ${event.date}: ` +
      `${event.declared} ítems revisados o con mantención, ` +
      `${event.maintained} con mantención y ${event.photos} ${event.photos === 1 ? 'foto' : 'fotos'}.`,
  };
}

/**
 * `checklist.reviewed` → el mantenedor que lo hizo (`createForUser`) +
 * ADMIN: el administrador se entera de cada validación, aceptada o
 * rechazada, para saber qué está pasando con los equipos.
 */
export const CHECKLIST_REVIEWED_ROLES: readonly Role[] = [ROLES.ADMIN];

export function buildChecklistReviewedTemplate(
  event: ChecklistReviewedEvent,
): NotificationTemplate {
  const aceptado = event.decision === 'ACCEPTED';
  return {
    tipo: DOMAIN_EVENTS.CHECKLIST_REVIEWED,
    titulo: aceptado
      ? `Chequeo de ${event.equipmentCode} aceptado`
      : `Chequeo de ${event.equipmentCode} rechazado`,
    cuerpo: aceptado
      ? `${event.reviewerName} aceptó el chequeo del ${event.date} de ${event.mechanicName}: el equipo quedó liberado.` +
        (event.comment
          ? `
${event.comment}`
          : '')
      : `${event.reviewerName} rechazó el chequeo del ${event.date} de ${event.mechanicName}. Hay que corregirlo y reenviarlo:
${event.comment ?? ''}`,
  };
}

/**
 * `document.expiring`, `light-service.due` y `preventive-service.due` →
 * MANTENEDOR + ADMIN (Módulo 4 · R21): para no operar con documentos vencidos
 * ni pasarse de la mantención. El administrador se entera de cada orden
 * preventiva que entra al tablero del mantenedor sin tener que mirarlo.
 * SECRETARIA (pedido del cliente, 20/11/2026): carga los documentos y la
 * pauta de los equipos, así que también se entera de lo que vence.
 */
export const VENCIMIENTO_ROLES: readonly Role[] = [
  ROLES.MANTENEDOR,
  ROLES.ADMIN,
  ROLES.SECRETARIA,
];

function nombreEquipo(code: string, plate: string | null): string {
  return plate ? `${code} (${plate})` : code;
}

function fechaLegible(dateOnly: string): string {
  const [y, m, d] = dateOnly.split('-');
  return `${d}-${m}-${y}`;
}

export function buildDocumentExpiringTemplate(
  event: DocumentExpiringEvent,
): NotificationTemplate {
  const equipo = nombreEquipo(event.equipmentCode, event.licensePlate);
  const fecha = fechaLegible(event.expiryDate);
  if (event.kind === 'VENCIDO') {
    return {
      tipo: DOMAIN_EVENTS.DOCUMENT_EXPIRING,
      titulo: `${event.documentLabel} vencido: ${equipo}`,
      cuerpo: `${event.documentLabel} de ${equipo} venció el ${fecha}. No operar el equipo hasta renovarlo.`,
    };
  }
  const dias =
    event.daysToExpiry === 0
      ? 'vence hoy'
      : `vence en ${event.daysToExpiry} ${event.daysToExpiry === 1 ? 'día' : 'días'}`;
  return {
    tipo: DOMAIN_EVENTS.DOCUMENT_EXPIRING,
    titulo: `${event.documentLabel} por vencer: ${equipo}`,
    cuerpo: `${event.documentLabel} de ${equipo} ${dias} (${fecha}).`,
  };
}

export function buildLightServiceDueTemplate(
  event: LightServiceDueEvent,
): NotificationTemplate {
  const equipo = nombreEquipo(event.equipmentCode, event.licensePlate);
  const faltan =
    event.remainingKm <= 0
      ? 'ya le toca'
      : `le faltan ${formatNumber(event.remainingKm)} km`;
  return {
    tipo: DOMAIN_EVENTS.LIGHT_SERVICE_DUE,
    titulo: `Mantención de ${formatNumber(event.nextKm)} km: ${equipo}`,
    cuerpo: `A ${equipo} ${faltan} para la mantención de los ${formatNumber(event.nextKm)} km. La orden ya está en el tablero del taller.`,
  };
}

export function buildPreventiveServiceDueTemplate(
  event: PreventiveServiceDueEvent,
): NotificationTemplate {
  const hito = `${formatNumber(event.milestone)} ${event.unit}`;
  const faltan =
    event.remaining <= 0
      ? 'ya le toca'
      : `le faltan ${formatNumber(event.remaining)} ${event.unit}`;
  // «las 250 h» pero «los 10.000 km»: el artículo sigue a la unidad.
  const articulo = event.unit === 'km' ? 'los' : 'las';
  return {
    tipo: DOMAIN_EVENTS.PREVENTIVE_SERVICE_DUE,
    titulo: `Mantención preventiva ${hito}: ${event.equipmentCode}`,
    cuerpo: `A ${event.equipmentCode} ${faltan} para la mantención de ${articulo} ${hito}. La orden ya está en el tablero del taller.`,
  };
}
