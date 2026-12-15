/**
 * Escucha los eventos de dominio (`common/events/domain-events.ts`) y los
 * traduce a notificaciones vía `NotificationsService`. Los dominios que
 * disparan estos eventos (Terreno/Mantenimiento/Inventario) se conectan en
 * una fase posterior — este listener ya queda listo para recibirlos.
 */
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { env } from '../common/config/env';
import {
  DOMAIN_EVENTS,
  type HallazgoCreatedEvent,
  type ItemLowStockEvent,
  type OrdenAssignedEvent,
  type OrdenCompletedEvent,
  type ChecklistReviewedEvent,
  type DocumentExpiringEvent,
  type LightServiceDueEvent,
  type PreventiveServiceDueEvent,
  type ChecklistSubmittedEvent,
  type RecordEditedEvent,
  type ShiftEndedWithOpenCardsEvent,
  type ShiftOpenCardsOverdueEvent,
  type ShiftExitReportSentEvent,
  type FuelLoadedEvent,
} from '../common/events/domain-events';
import { MailService } from '../mail/mail.service';
import { ShiftReportsService } from '../shifts/shift-reports.service';
import type { ShiftExitReportEmailStatus } from '../shifts/shift-exit-report-email-status';
import { NotificationsService } from './notifications.service';
import {
  HALLAZGO_CREATED_ROLES,
  HALLAZGO_ZONA_CREATED_ROLES,
  ITEM_LOW_STOCK_ROLES,
  ORDEN_ASSIGNED_ROLES,
  ORDEN_COMPLETED_ROLES,
  RECORD_EDITED_ROLES,
  CHECKLIST_REVIEWED_ROLES,
  VENCIMIENTO_ROLES,
  buildDocumentExpiringTemplate,
  buildLightServiceDueTemplate,
  buildPreventiveServiceDueTemplate,
  CHECKLIST_SUBMITTED_ROLES,
  buildChecklistReviewedTemplate,
  buildChecklistSubmittedTemplate,
  SHIFT_EXIT_REPORT_ROLES,
  buildHallazgoCreatedTemplate,
  buildRecordEditedTemplate,
  buildItemLowStockTemplate,
  buildOrdenAssignedTemplate,
  buildOrdenCompletedTemplate,
  buildShiftEndedWithOpenCardsTemplate,
  buildShiftOpenCardsOverdueAdminTemplate,
  buildShiftOpenCardsOverdueSupervisorTemplate,
  SHIFT_OPEN_CARDS_OVERDUE_ROLES,
  buildShiftExitReportSentTemplate,
  FUEL_LOADED_ROLES,
  buildFuelLoadedTemplate,
} from './notifications.constants';

@Injectable()
export class NotificationsListener {
  private readonly logger = new Logger(NotificationsListener.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly shiftReports: ShiftReportsService,
  ) {}

  @OnEvent(DOMAIN_EVENTS.HALLAZGO_CREATED)
  async onHallazgoCreated(event: HallazgoCreatedEvent): Promise<void> {
    const template = buildHallazgoCreatedTemplate(event);
    const roles =
      event.tipo === 'ZONA'
        ? HALLAZGO_ZONA_CREATED_ROLES
        : HALLAZGO_CREATED_ROLES;
    await this.notifications.createForRoles(roles, {
      ...template,
      data: { hallazgoId: event.hallazgoId, equipoId: event.equipoId ?? null },
    });
  }

  @OnEvent(DOMAIN_EVENTS.ORDEN_ASSIGNED)
  async onOrdenAssigned(event: OrdenAssignedEvent): Promise<void> {
    const template = buildOrdenAssignedTemplate(event);
    // OrdenTrabajo.equipoId es soft-ref: la UI de creación de OT puede haber
    // guardado el código del equipo en vez del id — se resuelve a un id real
    // antes de propagarlo en `data` para no romper la navegación del front.
    const equipoId = await this.notifications.resolveEquipoId(event.equipoId);
    const data = { ordenId: event.ordenId, equipoId };

    if (event.asignadoId) {
      await this.notifications.createForUser(event.asignadoId, {
        ...template,
        data,
      });
    } else {
      this.logger.debug(
        `orden.assigned sin asignadoId (ordenId="${event.ordenId}"), solo se notifica a SUPERVISOR`,
      );
    }

    await this.notifications.createForRoles(ORDEN_ASSIGNED_ROLES, {
      ...template,
      data,
    });
  }

  @OnEvent(DOMAIN_EVENTS.ORDEN_COMPLETED)
  async onOrdenCompleted(event: OrdenCompletedEvent): Promise<void> {
    const template = buildOrdenCompletedTemplate(event);
    // Ver comentario en `onOrdenAssigned`: mismo soft-ref, misma resolución.
    const equipoId = await this.notifications.resolveEquipoId(event.equipoId);
    await this.notifications.createForRoles(ORDEN_COMPLETED_ROLES, {
      ...template,
      data: { ordenId: event.ordenId, equipoId },
    });
  }

  @OnEvent(DOMAIN_EVENTS.CHECKLIST_SUBMITTED)
  async onChecklistSubmitted(event: ChecklistSubmittedEvent): Promise<void> {
    const template = buildChecklistSubmittedTemplate(event);
    await this.notifications.createForRoles(CHECKLIST_SUBMITTED_ROLES, {
      ...template,
      data: { checklistId: event.checklistId, equipmentId: event.equipmentId },
    });
  }

  @OnEvent(DOMAIN_EVENTS.CHECKLIST_REVIEWED)
  async onChecklistReviewed(event: ChecklistReviewedEvent): Promise<void> {
    const template = buildChecklistReviewedTemplate(event);
    // `decision`: el aviso de un rechazo lleva al mantenedor directo a corregirlo.
    const data = {
      checklistId: event.checklistId,
      equipmentId: event.equipmentId,
      decision: event.decision,
    };
    await this.notifications.createForUser(event.mechanicId, {
      ...template,
      data,
    });
    await this.notifications.createForRoles(CHECKLIST_REVIEWED_ROLES, {
      ...template,
      data,
    });
  }

  @OnEvent(DOMAIN_EVENTS.DOCUMENT_EXPIRING)
  async onDocumentExpiring(event: DocumentExpiringEvent): Promise<void> {
    await this.notifications.createForRoles(VENCIMIENTO_ROLES, {
      ...buildDocumentExpiringTemplate(event),
      data: {
        documentId: event.documentId,
        equipmentId: event.equipmentId,
        kind: event.kind,
      },
    });
  }

  @OnEvent(DOMAIN_EVENTS.LIGHT_SERVICE_DUE)
  async onLightServiceDue(event: LightServiceDueEvent): Promise<void> {
    await this.notifications.createForRoles(VENCIMIENTO_ROLES, {
      ...buildLightServiceDueTemplate(event),
      data: { equipmentId: event.equipmentId, ordenId: event.ordenId },
    });
  }

  @OnEvent(DOMAIN_EVENTS.PREVENTIVE_SERVICE_DUE)
  async onPreventiveServiceDue(
    event: PreventiveServiceDueEvent,
  ): Promise<void> {
    await this.notifications.createForRoles(VENCIMIENTO_ROLES, {
      ...buildPreventiveServiceDueTemplate(event),
      data: { equipmentId: event.equipmentId, ordenId: event.ordenId },
    });
  }

  /** Solo al supervisor del turno: es él quien tiene que cerrar sus tarjetas. */
  @OnEvent(DOMAIN_EVENTS.SHIFT_ENDED_WITH_OPEN_CARDS)
  async onShiftEndedWithOpenCards(
    event: ShiftEndedWithOpenCardsEvent,
  ): Promise<void> {
    await this.notifications.createForUser(event.supervisorId, {
      ...buildShiftEndedWithOpenCardsTemplate(event),
      data: {
        shiftId: event.shiftId,
        shiftDate: event.shiftDate,
        shiftType: event.shiftType,
      },
    });
  }

  /** Pasadas horas del fin del turno, los pesados siguen abiertos: se insiste
   * al supervisor (con correo, como el primer aviso) y se avisa al
   * administrador (in-app + push, sin correo), salvo que sea él mismo. */
  @OnEvent(DOMAIN_EVENTS.SHIFT_OPEN_CARDS_OVERDUE)
  async onShiftOpenCardsOverdue(
    event: ShiftOpenCardsOverdueEvent,
  ): Promise<void> {
    const data = {
      shiftId: event.shiftId,
      shiftDate: event.shiftDate,
      shiftType: event.shiftType,
    };
    await this.notifications.createForUser(event.supervisorId, {
      ...buildShiftOpenCardsOverdueSupervisorTemplate(event),
      data,
    });
    await this.notifications.createForRoles(
      SHIFT_OPEN_CARDS_OVERDUE_ROLES,
      {
        ...buildShiftOpenCardsOverdueAdminTemplate(event),
        data: { ...data, equipmentCodes: event.equipmentCodes },
      },
      { excludeUserIds: [event.supervisorId], email: false },
    );
  }

  /** Camioneta que cargó combustible → ADMIN, salvo quien la registró. */
  @OnEvent(DOMAIN_EVENTS.FUEL_LOADED)
  async onFuelLoaded(event: FuelLoadedEvent): Promise<void> {
    await this.notifications.createForRoles(
      FUEL_LOADED_ROLES,
      {
        ...buildFuelLoadedTemplate(event),
        data: {
          cargaId: event.cargaId,
          cardId: event.cardId,
          equipmentId: event.equipmentId,
          origin: event.origin,
        },
      },
      { excludeUserIds: [event.actorId], email: false },
    );
  }

  @OnEvent(DOMAIN_EVENTS.RECORD_EDITED)
  async onRecordEdited(event: RecordEditedEvent): Promise<void> {
    const template = buildRecordEditedTemplate(event);
    await this.notifications.createForRoles(RECORD_EDITED_ROLES, {
      ...template,
      data: { entity: event.entity, entityId: event.entityId },
    });
  }

  @OnEvent(DOMAIN_EVENTS.ITEM_LOW_STOCK)
  async onItemLowStock(event: ItemLowStockEvent): Promise<void> {
    const template = buildItemLowStockTemplate(event);
    await this.notifications.createForRoles(ITEM_LOW_STOCK_ROLES, {
      ...template,
      data: {
        itemId: event.itemId,
        branchId: event.branchId,
        quantity: event.quantity,
        minimumQuantity: event.minimumQuantity,
      },
    });
  }

  /**
   * `shift.exit-report` — único lugar que envía la notificación in-app Y el
   * correo con el PDF adjunto para este evento (ver docstring de
   * `NotificationsService.notifyRolesWithAttachment`). SIEMPRE actualiza
   * `emailStatus` al final vía `ShiftReportsService.markEmailStatus`, incluso
   * si algo falla — nunca deja el `'PENDING'` inicial colgado, y nunca deja
   * escapar la excepción (el evento se emite fire-and-forget DESPUÉS de que
   * la fila ya se confirmó, así que un error acá no puede tumbar la request
   * HTTP igual, pero dejarlo escapar generaría un unhandled rejection). Solo
   * orquesta: la escritura de `ShiftExitReport` y la lectura del PDF viven en
   * `ShiftReportsService`, dueño de ese modelo.
   */
  @OnEvent(DOMAIN_EVENTS.SHIFT_EXIT_REPORT_SENT)
  async onShiftExitReportSent(event: ShiftExitReportSentEvent): Promise<void> {
    let emailStatus: ShiftExitReportEmailStatus;

    try {
      emailStatus = await this.sendShiftExitReportNotifications(event);
    } catch (error) {
      this.logger.error(
        `No se pudo procesar shift.exit-report (reportId="${event.reportId}")`,
        error instanceof Error ? error.stack : undefined,
      );
      emailStatus = 'FAILED';
    }

    try {
      await this.shiftReports.markEmailStatus(
        event.reportId,
        emailStatus,
        event.fileKey,
      );
    } catch (error) {
      this.logger.error(
        `No se pudo actualizar emailStatus del reporte "${event.reportId}"`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  private async sendShiftExitReportNotifications(
    event: ShiftExitReportSentEvent,
  ): Promise<ShiftExitReportEmailStatus> {
    const template = buildShiftExitReportSentTemplate(event);
    const data = { reportId: event.reportId, shiftId: event.shiftId };

    // Reporte actualizado: reemplaza la notificación in-app anterior de ESTE
    // reporte (borra y vuelve a crear, así reaparece como no leída y sale el
    // push) en vez de acumular un aviso por cada reenvío.
    if (event.updated) {
      await this.notifications.deleteByTypeAndReportId(
        template.tipo,
        event.reportId,
      );
    }

    if (!this.mail.isConfigured()) {
      // Sin SMTP, igual se crea la notificación in-app — solo el correo
      // queda SKIPPED. `notifyRolesWithAttachment` de todas formas intentaría
      // `mail.sendMail` (no-op, devuelve false), así que evaluamos esto
      // ANTES para no reportar 'FAILED' por un no-op esperado.
      await this.notifications.createForRoles(SHIFT_EXIT_REPORT_ROLES, {
        ...template,
        data,
      });
      return 'SKIPPED';
    }

    const attachment = await this.shiftReports.getAttachment(event.reportId);
    const { recipientCount, allEmailsSent } =
      await this.notifications.notifyRolesWithAttachment(
        SHIFT_EXIT_REPORT_ROLES,
        { ...template, data },
        [attachment],
        env.shiftReportExtraRecipients,
      );

    if (recipientCount === 0) return 'SKIPPED';
    return allEmailsSent ? 'SENT' : 'FAILED';
  }
}
