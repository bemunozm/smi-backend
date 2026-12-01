import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  EquipmentStatus,
  EstadoOT,
  MovementReason,
  OrigenOT,
  PrioridadOT,
  TipoOT,
} from '@prisma/client';
import type { Prisma } from '@prisma/client';

import {
  assertExpectedLocked,
  definedFields,
} from '../common/concurrency/assert-expected-locked';
import type { ExpectedValues } from '../common/concurrency/expected-fields';
import { createOrReturn } from '../common/idempotency/create-or-return';
import { ERROR_CODES } from '../common/errors/error-codes';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  StockService,
  type PendingStockEvents,
} from '../inventory/stock.service';
import { StorageService } from '../storage/storage.service';
import { DOMAIN_EVENTS } from '../common/events/domain-events';
import type {
  OrdenAssignedEvent,
  OrdenCompletedEvent,
} from '../common/events/domain-events';
import { todayInBusinessTimeZone } from '../common/dates/business-time';
import { resolveAsignadosMap } from './common/asignado.util';
import { IntervencionesService } from './intervenciones.service';
import { currentCycle } from './maintenance-plans/maintenance-cycle';
import {
  computeMaintenanceStatus,
  planItemsForStatus,
} from './maintenance-plans/maintenance-plan-status';
import {
  assertLecturaNoBajaDeAnterior,
  assertLecturaNoSuperaActual,
  ESTADOS_ABIERTOS,
  LIGHT_SERVICE_RECORD_KIND,
  loadLightAnchors,
  loadPlanAnchors,
  notaLecturaHistorica,
  origenDetalleHistorica,
  PAUTA_ORIGEN_PREFIX,
} from './maintenance-plans/maintenance-anchors';
import {
  LIGHT_SERVICE_INTERVAL_KM,
  LIGHT_SERVICE_ORIGEN_PREFIX,
} from './vencimientos/vencimientos-rules';
import type { AsignadoResponseDto } from './dto/asignado-response.dto';
import type { CreateMantencionHistoricaDto } from './dto/create-mantencion-historica.dto';
import type { CreateOrdenDto } from './dto/create-orden.dto';
import type { FinalizarOrdenDto } from './dto/finalizar-orden.dto';
import type { OrdenFinalizadaResponseDto } from './dto/orden-finalizada-response.dto';
import type { OrdenResponseDto } from './dto/orden-response.dto';
import type { TareaResponseDto } from './dto/tarea-response.dto';
import type { UpdateOrdenDto } from './dto/update-orden.dto';

// `select` explícito (nunca el objeto Prisma crudo) — mismo criterio que
// `users.service.ts`: el shape público no se desincroniza en silencio si el
// modelo gana campos nuevos.
const ORDEN_SELECT = {
  id: true,
  equipoId: true,
  asignadoAId: true,
  hallazgoId: true,
  titulo: true,
  estado: true,
  prioridad: true,
  tipo: true,
  origen: true,
  origenDetalle: true,
  pautaMilestone: true,
  pautaCycle: true,
  createdAt: true,
  updatedAt: true,
  tareas: {
    select: {
      id: true,
      texto: true,
      hecha: true,
      posicion: true,
      planItemId: true,
      notas: true,
      fotoKey: true,
      hechaPorNombre: true,
      hechaAt: true,
    },
    orderBy: { posicion: 'asc' },
  },
} satisfies Prisma.OrdenTrabajoSelect;

type SelectedOrden = Prisma.OrdenTrabajoGetPayload<{
  select: typeof ORDEN_SELECT;
}>;

const TAREA_SELECT = {
  id: true,
  texto: true,
  hecha: true,
  posicion: true,
  notas: true,
  fotoKey: true,
  hechaPorNombre: true,
  hechaAt: true,
} satisfies Prisma.TareaOTSelect;

/** Lo que `createHistorica` necesita del equipo para fechar y anclar la mantención. */
const HISTORICA_EQUIPO_SELECT = {
  id: true,
  internalCode: true,
  equipmentClass: true,
  controlUnit: true,
  currentHourmeter: true,
  currentMileage: true,
} satisfies Prisma.EquipmentSelect;

type Editor = { id: string; name: string };

/** Cliente de Prisma o el `tx` de una transacción. */
type Db = Prisma.TransactionClient | PrismaService;

/**
 * Lo que el cierre de una orden escribe como ancla: los registros del hito de
 * la pauta o el servicio de un liviano sin pauta, con la lectura a usar (la
 * informada o, sin ella, la actual del equipo).
 *
 * `manual`: la orden PREVENTIVA hecha a mano (sin hito de la pauta) que cuenta
 * como la próxima mantención — en la pauta, el hito que se le asigna y las
 * operaciones de ese hito (sus tareas no están atadas a la pauta); en ambos,
 * las órdenes de pauta o de servicio abiertas que reemplaza y se cancelan.
 */
type CierreLectura =
  | {
      tipo: 'PAUTA';
      equipmentId: string;
      cycle: number;
      milestone: number;
      lectura: number | null;
      manual?: {
        items: { id: string; description: string; kind: string }[];
        reemplazadas: OrdenReemplazada[];
      };
    }
  | {
      tipo: 'LIVIANO';
      equipmentId: string;
      lectura: number | null;
      manual?: { reemplazadas: OrdenReemplazada[] };
    }
  /**
   * El último cambio del equipo lo escribió OTRA orden que se completó después
   * de crear esta manual: esa mantención ya está contada (ver
   * `cerradaDespuesDe`). No mueve el ancla ni cancela nada; el cierre sigue.
   */
  | { tipo: 'YA_REGISTRADA' };

/** La orden del aviso (pauta o servicio de liviano) que reemplaza una manual. */
type OrdenReemplazada = { id: string; origenDetalle: string | null };

/** Opciones de la transacción de `finalizar` (ver el comentario de uso). */
const FINALIZAR_TX_OPTIONS = { maxWait: 5_000, timeout: 15_000 };

/** La unidad de Flota cuyo estado declara el cierre («Finalizar tarea»). */
type EquipoACerrar = { id: string; status: EquipmentStatus };

/** Cómo se nombra cada dato en el mensaje de conflicto (`STALE_UPDATE`). */
const CAMPO_LABEL: Record<string, string> = {
  estado: 'Estado',
  asignadoAId: 'Asignado a',
  prioridad: 'Prioridad',
  titulo: 'Título',
};

@Injectable()
export class OrdenesService {
  private readonly logger = new Logger(OrdenesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly storage: StorageService,
    private readonly stock: StockService,
    // Solo en este sentido (órdenes → intervenciones): `IntervencionesService`
    // no conoce a `OrdenesService`, así que no hay dependencia circular.
    private readonly intervenciones: IntervencionesService,
  ) {}

  async findAll(estado?: EstadoOT): Promise<OrdenResponseDto[]> {
    const ordenes = await this.prisma.ordenTrabajo.findMany({
      where: estado ? { estado } : undefined,
      select: ORDEN_SELECT,
      orderBy: { createdAt: 'desc' },
    });

    const asignados = await resolveAsignadosMap(
      this.prisma,
      ordenes.map((orden) => orden.asignadoAId),
    );

    return Promise.all(
      ordenes.map((orden) => this.toResponseDto(orden, asignados)),
    );
  }

  async findOne(id: string): Promise<OrdenResponseDto> {
    const orden = await this.findOrdenOrThrow(id);
    const asignados = await resolveAsignadosMap(this.prisma, [
      orden.asignadoAId,
    ]);
    return this.toResponseDto(orden, asignados);
  }

  async create(dto: CreateOrdenDto, userId: string): Promise<OrdenResponseDto> {
    return createOrReturn({
      id: dto.id,
      userId,
      conflictMessage:
        'Ya existe una orden de trabajo con ese id de otro usuario',
      findExisting: async (id) => {
        const owner = await this.prisma.ordenTrabajo.findUnique({
          where: { id },
          select: { createdById: true },
        });
        if (!owner) return null;
        return { ownerId: owner.createdById, result: () => this.findOne(id) };
      },
      create: () => this.createFresh(dto, userId),
    });
  }

  private async createFresh(
    dto: CreateOrdenDto,
    userId: string,
  ): Promise<OrdenResponseDto> {
    const data = {
      ...(dto.id ? { id: dto.id } : {}),
      createdById: userId,
      equipoId: dto.equipoId,
      hallazgoId: dto.hallazgoId,
      titulo: dto.titulo,
      prioridad: dto.prioridad,
      tipo: dto.tipo,
      origen: dto.origen,
      origenDetalle: dto.origenDetalle,
      asignadoAId: dto.asignadoAId,
      tareas: dto.tareas
        ? {
            create: dto.tareas.map((tarea, index) => ({
              texto: tarea.texto,
              posicion: index,
            })),
          }
        : undefined,
    } satisfies Prisma.OrdenTrabajoUncheckedCreateInput;

    let orden: SelectedOrden;
    if (dto.hallazgoId) {
      // Orden nacida de un hallazgo: tomarlo y marcarlo EN_PROCESO son UNA
      // sola cosa — si el hallazgo ya lo tomó otro (no está ABIERTO), no se
      // crea una segunda orden en silencio.
      const hallazgoId = dto.hallazgoId;
      orden = await this.prisma.$transaction(async (tx) => {
        const hallazgo = await tx.hallazgo.findUnique({
          where: { id: hallazgoId },
          select: { id: true, tipo: true },
        });
        if (!hallazgo) {
          throw new NotFoundException(
            `Hallazgo con id "${hallazgoId}" no encontrado`,
          );
        }
        // Un hallazgo de zona (camino, cancha) no tiene máquina para el
        // taller: lo atiende el administrador desde Hallazgos.
        if (hallazgo.tipo === 'ZONA') {
          throw new BadRequestException(
            'Un hallazgo de zona no se atiende en el taller.',
          );
        }
        // Claim CONDICIONAL atómico: "tómalo solo si sigue ABIERTO". Dos
        // creates concurrentes sobre el mismo hallazgo no pueden ganar los
        // dos — el que llega segundo ve count 0 y pierde limpio, sin dejar
        // una segunda OT ligada en silencio.
        const claimed = await tx.hallazgo.updateMany({
          where: { id: hallazgoId, estado: 'ABIERTO' },
          data: { estado: 'EN_PROCESO' },
        });
        if (claimed.count === 0) {
          throw new ConflictException(
            'El hallazgo ya está en proceso o cerrado',
          );
        }
        return tx.ordenTrabajo.create({
          data,
          select: ORDEN_SELECT,
        });
      });
    } else {
      orden = await this.prisma.ordenTrabajo.create({
        data,
        select: ORDEN_SELECT,
      });
    }

    this.logger.log(`Orden de trabajo creada: ${orden.id}`);

    const asignados = await resolveAsignadosMap(this.prisma, [
      orden.asignadoAId,
    ]);
    return this.toResponseDto(orden, asignados);
  }

  /**
   * Mantención hecha ANTES de usar la aplicación (equipos antiguos que entran
   * a Flota con historia previa): una OT que nace COMPLETADA, con una única
   * tarea hecha cuyo `hechaAt` es la fecha declarada. Así la ficha del equipo
   * (`ultimaMantencion`) y el registro «Mantenciones» la fechan con la MISMA
   * regla que una mantención real del taller (la última tarea completada
   * manda), sin un modelo paralelo. Nace completada, así que no emite avisos
   * de transición ni toca hallazgos/estado del equipo.
   */
  async createHistorica(
    dto: CreateMantencionHistoricaDto,
    userId: string,
  ): Promise<OrdenResponseDto> {
    // Futuro no: una mantención "histórica" de la próxima semana es un error
    // de tipeo. Hoy (en horario de faena) sí — cargar lo de esta mañana vale.
    const hoy = todayInBusinessTimeZone(new Date());
    if (dto.fecha > hoy) {
      throw new BadRequestException(
        'La fecha de una mantención anterior no puede ser futura',
      );
    }

    // Acepta id de Flota o código interno (misma tolerancia que
    // `resolveEquipmentId`) y guarda el CÓDIGO, como las OT del taller. A
    // diferencia del cierre de una OT (donde un equipo no resuelto solo se
    // loguea), acá se exige que exista: el único sentido de este registro es
    // colgarle historia a una unidad concreta.
    const equipment =
      (await this.prisma.equipment.findUnique({
        where: { id: dto.equipoId },
        select: HISTORICA_EQUIPO_SELECT,
      })) ??
      (await this.prisma.equipment.findUnique({
        where: { internalCode: dto.equipoId },
        select: HISTORICA_EQUIPO_SELECT,
      }));
    if (!equipment) {
      throw new NotFoundException(
        `Equipo "${dto.equipoId}" no encontrado en Flota`,
      );
    }

    // Mediodía UTC, no medianoche: la UI formatea `hechaAt` en hora local de
    // Chile (UTC-3/-4), y una medianoche UTC se mostraría como el día
    // anterior.
    const hechaAt = new Date(`${dto.fecha}T12:00:00.000Z`);

    // La lectura queda como nota de la tarea (visible en el detalle de la
    // mantención), con la unidad del equipo: kilometraje para un liviano
    // (`controlUnit` KM), horómetro para un pesado (HOURS).
    const notas =
      dto.lectura != null
        ? notaLecturaHistorica(dto.lectura, equipment.controlUnit)
        : null;

    // Todo se valida ANTES de escribir: un 400 no deja nada a medias.
    const actual =
      equipment.controlUnit === 'KM'
        ? equipment.currentMileage
        : equipment.currentHourmeter;
    if (dto.lectura != null) {
      assertLecturaNoSuperaActual(dto.lectura, actual ?? null);
    }
    const plan = await this.prisma.maintenancePlan.findUnique({
      where: { equipmentId: equipment.id },
      select: {
        milestones: true,
        initialMilestone: true,
        items: {
          select: {
            id: true,
            description: true,
            kind: true,
            milestones: true,
          },
          orderBy: { position: 'asc' },
        },
      },
    });

    // Solo una preventiva es un cambio real: una correctiva queda en la
    // historia, pero no escribe el ancla de la pauta ni el servicio del liviano.
    const preventiva = (dto.tipo ?? TipoOT.PREVENTIVA) === TipoOT.PREVENTIVA;
    if (!preventiva && dto.milestone != null) {
      throw new BadRequestException(
        'Solo una mantención preventiva cuenta para la pauta.',
      );
    }

    // Ancla de la pauta: con `milestone` y pauta, una fila por operación del
    // hito. Sin `milestone` el equipo con pauta queda como antes (solo OT).
    let registrosPauta: {
      cycle: number;
      milestone: number;
      items: { id: string; description: string; kind: string }[];
    } | null = null;
    if (plan && dto.milestone != null) {
      if (dto.lectura == null) {
        throw new BadRequestException(
          'Indica el horómetro/kilometraje de la mantención',
        );
      }
      const esInicial = dto.milestone === plan.initialMilestone;
      if (!esInicial && !plan.milestones.includes(dto.milestone)) {
        throw new BadRequestException(
          'Ese hito no pertenece a la pauta del equipo',
        );
      }
      const items = plan.items.filter((i) =>
        i.milestones.includes(dto.milestone as number),
      );
      if (items.length === 0) {
        throw new BadRequestException(
          'Esa mantención no tiene operaciones en la pauta',
        );
      }
      const largoCiclo = Math.max(0, ...plan.milestones);
      registrosPauta = {
        cycle: esInicial ? 1 : currentCycle(dto.lectura, largoCiclo),
        milestone: dto.milestone,
        items,
      };
    }
    // Liviano en km sin pauta: su servicio es el ancla (regla de los 10.000 km).
    const servicioLiviano =
      preventiva &&
      !plan &&
      dto.lectura != null &&
      equipment.equipmentClass === 'LIGHT' &&
      equipment.controlUnit === 'KM';

    // Quién la hizo: lo declarado o, sin eso, el usuario que la registra.
    const realizadaPor = dto.realizadaPor?.trim() || null;
    let doneByName = realizadaPor ?? userId;
    if ((registrosPauta || servicioLiviano) && !realizadaPor) {
      const autor = (await resolveAsignadosMap(this.prisma, [userId])).get(
        userId,
      );
      doneByName = autor?.nombre ?? userId;
    }

    // La OT y sus registros van en UNA transacción: la historia y el ancla
    // no pueden quedar contando cosas distintas.
    const orden = await this.prisma.$transaction(async (tx) => {
      const creada = await tx.ordenTrabajo.create({
        data: {
          createdById: userId,
          equipoId: equipment.internalCode,
          titulo: dto.titulo,
          estado: EstadoOT.COMPLETADA,
          // Nace completada: su cierre es su registro (no la fecha declarada).
          completedAt: new Date(),
          tipo: dto.tipo ?? TipoOT.PREVENTIVA,
          origen: OrigenOT.MANUAL,
          origenDetalle: origenDetalleHistorica(dto.observaciones),
          tareas: {
            create: [
              {
                texto: dto.titulo,
                hecha: true,
                posicion: 0,
                hechaAt,
                // Mismo snapshot que llena el taller al completar una tarea —
                // la columna «Mantenedor» del registro y el «Realizada por»
                // del detalle salen de acá.
                hechaPorNombre: realizadaPor,
                notas,
              },
            ],
          },
        },
        select: ORDEN_SELECT,
      });

      if (registrosPauta && dto.lectura != null) {
        const { cycle, milestone, items } = registrosPauta;
        for (const item of items) {
          await tx.maintenanceRecord.upsert({
            where: {
              planItemId_cycle_milestone: {
                planItemId: item.id,
                cycle,
                milestone,
              },
            },
            create: {
              equipmentId: equipment.id,
              planItemId: item.id,
              cycle,
              milestone,
              description: item.description,
              kind: item.kind,
              counterAt: dto.lectura,
              doneAt: hechaAt,
              doneById: userId,
              doneByName,
              // El último cambio queda ligado a su orden: la pizarra corrige
              // también sus datos.
              ordenId: creada.id,
            },
            // Ya registrada (marca previa de la grilla): la mantención real
            // manda sobre cuándo y con qué lectura se hizo.
            update: {
              counterAt: dto.lectura,
              doneAt: hechaAt,
              ordenId: creada.id,
            },
          });
        }
      } else if (servicioLiviano && dto.lectura != null) {
        await this.crearServicioLiviano(tx, {
          equipmentId: equipment.id,
          description: dto.titulo,
          counterAt: dto.lectura,
          editor: { id: userId, name: doneByName },
          doneAt: hechaAt,
          ordenId: creada.id,
        });
      }
      return creada;
    });

    this.logger.log(
      `Mantención histórica registrada: ${orden.id} (${equipment.internalCode}, ${dto.fecha})`,
    );

    const asignados = await resolveAsignadosMap(this.prisma, [
      orden.asignadoAId,
    ]);
    return this.toResponseDto(orden, asignados);
  }

  async update(
    id: string,
    dto: UpdateOrdenDto,
    editor: Editor,
    expected?: ExpectedValues,
  ): Promise<OrdenResponseDto> {
    // La lectura de la mantención es del cierre: fuera de él no hay a qué
    // mantención atribuirla.
    if (dto.lecturaMantencion != null && dto.estado !== EstadoOT.COMPLETADA) {
      throw new BadRequestException(
        'La lectura de la mantención solo se informa al completar la orden',
      );
    }
    const ordenAnterior = await this.findOrdenOrThrow(id);

    // "Finalizar tarea" del taller: el mantenedor declara cómo queda la
    // unidad SOLO al completar la orden — fuera de ese cruce sería un canal
    // paralelo al PATCH de Flota, que tiene su propio gate de roles.
    if (dto.equipmentStatus && dto.estado !== EstadoOT.COMPLETADA) {
      throw new BadRequestException(
        'El estado del equipo solo puede cambiarse al completar la orden',
      );
    }
    const equipo = await this.resolverEquipoACerrar(
      ordenAnterior,
      dto.equipmentStatus,
    );

    // La escritura y la transición del hallazgo ligado van juntas: una orden
    // completada cuyo hallazgo quedó ABIERTO contaría dos historias.
    //
    // El estado previo se toma SIEMPRE bajo el bloqueo de la fila, haya o no
    // `X-Expected` (sin ella no hay precondición que comparar): es el que
    // decide si hubo transición —y por lo tanto aviso y ancla—, no el de la
    // lectura de arriba. Dos cierres simultáneos (un reintento offline
    // mientras el primero confirma) no cruzan los dos: el segundo espera y ve
    // la orden ya COMPLETADA.
    const { orden, estadoAnterior } = await this.prisma.$transaction(
      async (tx) => {
        const vigente = await this.bloquearOrden(tx, id, {
          expected,
          desired: definedFields({
            estado: dto.estado,
            asignadoAId: dto.asignadoAId,
            prioridad: dto.prioridad,
            titulo: dto.titulo,
          }),
        });
        const actualizada = await this.escribirOrden(tx, {
          ordenAnterior,
          vigente,
          data: {
            estado: dto.estado,
            asignadoAId: dto.asignadoAId,
            prioridad: dto.prioridad,
            titulo: dto.titulo,
          },
          lecturaMantencion: dto.lecturaMantencion,
          incluirManual: dto.isScheduledService === true,
          equipo,
          editor,
        });
        return { orden: actualizada, estadoAnterior: vigente.estado };
      },
    );

    this.logger.log(`Orden de trabajo actualizada: ${id}`);

    // Después del commit: un aviso de una escritura que se revierte avisaría
    // de un cambio que nunca existió.
    this.emitTransicionEstado(estadoAnterior, orden);

    const asignados = await resolveAsignadosMap(this.prisma, [
      orden.asignadoAId,
    ]);
    return this.toResponseDto(orden, asignados);
  }

  /**
   * «Finalizar tarea» en UNA transacción: la intervención del cierre (con el
   * descuento de stock de sus insumos) y el cruce de la orden a COMPLETADA
   * (ancla de la pizarra, responsable, hallazgo ligado y estado del equipo) —
   * o queda todo o no queda nada.
   *
   * Antes eran dos requests (POST intervención + PATCH orden): si el PATCH se
   * rechazaba (p. ej. la lectura de la mantención no valía), la intervención y
   * el stock ya estaban escritos y la orden seguía EN_PROCESO, sin pizarra.
   *
   * `dto.id` es el id de la intervención y la clave de idempotencia: el
   * reintento offline de un cierre que ya confirmó devuelve la orden y esa
   * intervención sin volver a escribir (ni a descontar stock).
   */
  async finalizar(
    id: string,
    dto: FinalizarOrdenDto,
    editor: Editor,
  ): Promise<OrdenFinalizadaResponseDto> {
    return createOrReturn({
      id: dto.id,
      userId: editor.id,
      conflictMessage: 'Ya existe una intervención con ese id de otro usuario',
      findExisting: async (intervencionId) => {
        const existing = await this.intervenciones.findExisting(intervencionId);
        if (!existing) return null;
        // Del mismo usuario pero de otra orden: no es un reintento de ESTE
        // cierre, y devolverla mezclaría dos historias.
        if (existing.ownerId === editor.id && existing.ordenId !== id) {
          throw new ConflictException({
            message: 'Ese id de intervención ya se usó en otra operación',
            code: ERROR_CODES.ID_CONFLICT,
          });
        }
        return {
          ownerId: existing.ownerId,
          result: async () => {
            const orden = await this.findOne(id);
            // Solo es un reintento de ESTE cierre si la orden quedó
            // COMPLETADA (el cierre es atómico). Si sigue abierta, la
            // intervención vino de otro camino (el POST suelto cuyo PATCH
            // falló): responder «finalizada» repetiría el bug original.
            if (orden.estado !== EstadoOT.COMPLETADA) {
              throw new ConflictException(
                'Esa intervención ya existe pero la operación no quedó finalizada; vuelve a finalizarla',
              );
            }
            return { orden, intervencion: await existing.result() };
          },
        };
      },
      create: () => this.finalizarFresh(id, dto, editor),
    });
  }

  private async finalizarFresh(
    id: string,
    dto: FinalizarOrdenDto,
    editor: Editor,
  ): Promise<OrdenFinalizadaResponseDto> {
    const ordenAnterior = await this.findOrdenOrThrow(id);
    this.assertFinalizable(ordenAnterior.estado);

    // Todo lo que puede rechazar el cierre va ANTES de escribir (y de
    // reclamar la foto): una lectura inválida responde 400 sin dejar
    // intervención, movimiento de stock ni cambio en la orden. Dentro de la
    // transacción se vuelve a validar al escribir el ancla.
    if (dto.lecturaMantencion != null) {
      await this.resolverLecturaCierre(
        this.prisma,
        ordenAnterior,
        dto.lecturaMantencion,
        { incluirManual: dto.isScheduledService === true },
      );
    }
    const equipo = await this.resolverEquipoACerrar(
      ordenAnterior,
      dto.equipmentStatus,
    );
    const preparada = await this.intervenciones.preparar(
      ordenAnterior,
      dto,
      editor.id,
    );

    const events: PendingStockEvents = [];
    let cierre: {
      orden: SelectedOrden;
      intervencion: Awaited<
        ReturnType<IntervencionesService['crearEnTransaccion']>
      >;
      estadoAnterior: EstadoOT;
    };
    try {
      cierre = await this.prisma.$transaction(async (tx) => {
        // Bajo el bloqueo: dos «Finalizar» simultáneos no cruzan los dos. El
        // que espera ve la orden ya COMPLETADA y pierde con 409 (si era el
        // mismo cierre, `createOrReturn` encuentra la intervención ganadora y
        // devuelve esa).
        const vigente = await this.bloquearOrden(tx, id, {
          desired: { estado: EstadoOT.COMPLETADA },
        });
        this.assertFinalizable(vigente.estado);
        const intervencion = await this.intervenciones.crearEnTransaccion(
          tx,
          preparada,
          events,
        );
        const orden = await this.escribirOrden(tx, {
          ordenAnterior,
          vigente,
          data: { estado: EstadoOT.COMPLETADA },
          lecturaMantencion: dto.lecturaMantencion,
          incluirManual: dto.isScheduledService === true,
          equipo,
          editor,
        });
        return { orden, intervencion, estadoAnterior: vigente.estado };
        // Más larga que el PATCH (un `stock.issue` por insumo + el ancla): el
        // timeout por defecto de Prisma (5 s) podría cortar un cierre válido
        // con varios insumos sobre una base lenta.
      }, FINALIZAR_TX_OPTIONS);
    } catch (error: unknown) {
      await this.intervenciones.descartar(preparada);
      throw error;
    }

    // Después del commit: avisos de stock bajo y de la orden completada.
    this.stock.emitPending(events);
    this.emitTransicionEstado(cierre.estadoAnterior, cierre.orden);
    this.logger.log(
      `Orden de trabajo finalizada: ${id} (intervención ${cierre.intervencion.id})`,
    );

    const asignados = await resolveAsignadosMap(this.prisma, [
      cierre.orden.asignadoAId,
    ]);
    return {
      orden: await this.toResponseDto(cierre.orden, asignados),
      intervencion: await this.intervenciones.shapeOne(cierre.intervencion),
    };
  }

  /** Una orden finalizada o cancelada ya no se cierra (es historial). */
  private assertFinalizable(estado: EstadoOT): void {
    if (estado === EstadoOT.COMPLETADA) {
      throw new ConflictException('La operación ya está finalizada');
    }
    if (estado === EstadoOT.CANCELADA) {
      throw new ConflictException('La operación está cancelada');
    }
  }

  /**
   * Bloquea la fila de la orden (`SELECT ... FOR UPDATE`) y devuelve su valor
   * vigente, validando `X-Expected` si vino. Lo que se decide a partir de él
   * (si hubo transición, el responsable) es siempre sobre el dato vigente.
   */
  private bloquearOrden(
    tx: Prisma.TransactionClient,
    id: string,
    opciones: { expected?: ExpectedValues; desired: Record<string, unknown> },
  ): Promise<{
    estado: EstadoOT;
    asignadoAId: string | null;
    prioridad: PrioridadOT;
    titulo: string;
  }> {
    return assertExpectedLocked({
      tx,
      table: 'ordenTrabajo',
      id,
      expected: opciones.expected,
      read: (db) =>
        db.ordenTrabajo.findUnique({
          where: { id },
          select: {
            estado: true,
            asignadoAId: true,
            prioridad: true,
            titulo: true,
          },
        }),
      // Solo los campos de la ORDEN: `equipmentStatus` no es columna de la
      // fila y no participa de la precondición.
      desired: opciones.desired,
      labels: CAMPO_LABEL,
      notFoundMessage: `Orden de trabajo con id "${id}" no encontrada`,
    });
  }

  /**
   * `equipoId` de la OT es texto libre (suele ser el código interno): se
   * resuelve contra Flota igual que en los insumos. Si no resuelve, el cierre
   * NO se bloquea — no hay unidad que actualizar.
   */
  private async resolverEquipoACerrar(
    orden: SelectedOrden,
    status: EquipmentStatus | undefined,
  ): Promise<EquipoACerrar | null> {
    if (!status) return null;
    const equipmentId = await this.resolveEquipmentId(orden.equipoId);
    if (!equipmentId) {
      this.logger.warn(
        `Orden ${orden.id}: equipo "${orden.equipoId}" no resuelto en Flota — su estado no se actualiza`,
      );
      return null;
    }
    return { id: equipmentId, status };
  }

  /**
   * Escribe la orden bajo el bloqueo y, en el CRUCE a COMPLETADA, el resto
   * del cierre en la MISMA transacción. Lo comparten el PATCH (`update`) y
   * `finalizar`, para que cerrar por cualquiera de los dos cuente la misma
   * historia:
   *
   * 1. El ancla (la última mantención real, la que mueve la pizarra) se
   *    escribe ANTES que la orden: si la lectura no vale, el 400 sale sin
   *    haber escrito nada. El reintento de un cierre ya aplicado no cruza y
   *    no la vuelve a escribir.
   * 2. Quien la pasa a EN_PROCESO o la completa queda como responsable si
   *    nadie estaba asignado (pedido del cliente, 17/11/2026: el tablero
   *    mostraba «Sin asignar» en operaciones que alguien sí trabajó).
   * 3. El hallazgo ligado sigue a la orden (`syncHallazgoEstado`).
   * 4. El estado del equipo declarado al cerrar: una orden completada con el
   *    equipo a medio actualizar contaría dos historias.
   */
  private async escribirOrden(
    tx: Prisma.TransactionClient,
    cambio: {
      /** La orden leída antes de la transacción (tareas, hito, equipo). */
      ordenAnterior: SelectedOrden;
      /** Su valor vigente bajo el bloqueo: decide si hay transición. */
      vigente: { estado: EstadoOT; asignadoAId: string | null };
      data: {
        estado?: EstadoOT;
        asignadoAId?: string;
        prioridad?: PrioridadOT;
        titulo?: string;
      };
      lecturaMantencion?: number;
      /** Una PREVENTIVA manual declarada como la mantención de la pauta
       * (`isScheduledService`): solo así mueve el último cambio. */
      incluirManual?: boolean;
      equipo: EquipoACerrar | null;
      editor: Editor;
    },
  ): Promise<SelectedOrden> {
    const { ordenAnterior, vigente, data, equipo, editor } = cambio;

    // Una cancelada es historial: completarla revive, p. ej., la orden de la
    // pauta que reemplazó una preventiva manual y volvería a escribir su hito
    // (el último cambio podría ir hacia atrás).
    if (
      data.estado === EstadoOT.COMPLETADA &&
      vigente.estado === EstadoOT.CANCELADA
    ) {
      throw new ConflictException(
        'La operación está cancelada: no se puede finalizar.',
      );
    }

    if (
      data.estado === EstadoOT.COMPLETADA &&
      vigente.estado !== EstadoOT.COMPLETADA
    ) {
      await this.aplicarLecturaCierre(
        tx,
        ordenAnterior,
        cambio.lecturaMantencion,
        editor,
        { incluirManual: cambio.incluirManual === true },
      );
    }

    // La fecha de cierre se escribe SOLO en el cruce a COMPLETADA (ver
    // `completedAt`); si la orden sale de COMPLETADA, vuelve a nulo.
    const completedAt =
      data.estado === EstadoOT.COMPLETADA &&
      vigente.estado !== EstadoOT.COMPLETADA
        ? new Date()
        : data.estado !== undefined &&
            data.estado !== EstadoOT.COMPLETADA &&
            vigente.estado === EstadoOT.COMPLETADA
          ? null
          : undefined;

    const actualizada = await tx.ordenTrabajo.update({
      where: { id: ordenAnterior.id },
      data: {
        estado: data.estado,
        ...(completedAt !== undefined ? { completedAt } : {}),
        asignadoAId:
          data.asignadoAId ??
          (vigente.asignadoAId == null &&
          (data.estado === EstadoOT.EN_PROCESO ||
            data.estado === EstadoOT.COMPLETADA)
            ? editor.id
            : undefined),
        prioridad: data.prioridad,
        titulo: data.titulo,
      },
      select: ORDEN_SELECT,
    });

    await this.syncHallazgoEstado(tx, actualizada, vigente.estado);

    if (equipo) {
      await tx.equipment.update({
        where: { id: equipo.id },
        data: { status: equipo.status },
      });
    }
    return actualizada;
  }

  /**
   * Borra una operación PENDIENTE, ASIGNADA o EN_PROCESO (las completadas y
   * canceladas son historial). Pedido del cliente (17/11/2026).
   *
   * - `yaHecha` (solo preventivas de la pauta): antes de borrar escribe el
   *   registro del hito, igual que al completarla (`aplicarLecturaCierre`):
   *   queda como último cambio y la pauta no la vuelve a crear. Sin él, la
   *   revisión automática la vuelve a crear cuando le toque.
   * - Un hallazgo ligado que seguía EN_PROCESO vuelve a ABIERTO (a la bandeja
   *   del taller), igual que al cancelar.
   * - Tareas e intervenciones se van por cascada; los insumos ya descontados
   *   no se devuelven (se usaron). Las fotos se borran del bucket después.
   */
  async remove(
    id: string,
    opciones: { yaHecha?: boolean; lecturaMantencion?: number },
    editor: Editor,
  ): Promise<{ registradaComoHecha: boolean }> {
    const orden = await this.findOrdenOrThrow(id);
    if (
      orden.estado === EstadoOT.COMPLETADA ||
      orden.estado === EstadoOT.CANCELADA
    ) {
      throw new ConflictException(
        'Solo se eliminan operaciones pendientes o en proceso: las finalizadas quedan en el historial.',
      );
    }
    const registrar = opciones.yaHecha === true;
    // Lo que se registra como hecho: la orden tal cual (pauta con hito y
    // vuelta, o servicio de un liviano) o, en una orden de pauta anterior a
    // esos campos, la misma orden con el hito y la vuelta leídos de su
    // «Pauta: 250 h · ciclo 2» y las operaciones de la pauta de ese hito.
    const aRegistrar = registrar ? await this.ordenParaRegistrar(orden) : orden;
    // Una lectura inválida (o una orden sin nada que registrar) se rechaza
    // antes de escribir nada.
    if (
      registrar &&
      !(await this.resolverLecturaCierre(
        this.prisma,
        aRegistrar,
        opciones.lecturaMantencion,
        { incluirManual: false },
      ))
    ) {
      throw new BadRequestException(
        'Esta operación no es una mantención de la pauta ni un servicio de liviano: no hay nada que registrar como hecho.',
      );
    }
    const intervenciones = await this.prisma.intervencion.findMany({
      where: { ordenId: id },
      select: { fotoKey: true, fotos: { select: { key: true } } },
    });
    // `fotoKey` repite la primera de `fotos`: el Set evita borrarla dos veces.
    const fotos = [
      ...new Set(
        [
          ...orden.tareas.map((t) => t.fotoKey),
          ...intervenciones.flatMap((i) => [
            i.fotoKey,
            ...i.fotos.map((foto) => foto.key),
          ]),
        ].filter((key): key is string => !!key),
      ),
    ];

    await this.prisma.$transaction(async (tx) => {
      if (registrar) {
        // Solo las que el sistema volvería a crear: una manual borrada no
        // vuelve, y la que se hizo se registra finalizándola.
        await this.aplicarLecturaCierre(
          tx,
          aRegistrar,
          opciones.lecturaMantencion,
          editor,
          { incluirManual: false },
        );
      }
      if (orden.hallazgoId) {
        await tx.hallazgo.updateMany({
          where: { id: orden.hallazgoId, estado: 'EN_PROCESO' },
          data: { estado: 'ABIERTO' },
        });
      }
      await tx.ordenTrabajo.delete({ where: { id } });
      // Los registros del hito (los de «ya se hizo» y los de tareas marcadas)
      // se quedan, pero sin apuntar a una orden que ya no existe: la pizarra
      // los trata como un cambio sin orden.
      await tx.maintenanceRecord.updateMany({
        where: { ordenId: id },
        data: { ordenId: null },
      });
    });

    for (const key of fotos) await this.storage.deleteBestEffort(key);
    this.logger.log(
      `Orden de trabajo eliminada: ${id} (${orden.titulo}) por ${editor.name ?? editor.id}${registrar ? ', registrada como hecha' : ''}`,
    );
    return { registradaComoHecha: registrar };
  }

  /**
   * La orden con la que se escribe el registro de «ya se hizo». Una orden de
   * pauta creada antes de `pautaCycle`/`pautaMilestone` solo tiene el hito en
   * `origenDetalle` («Pauta: 1.250 h · ciclo 2») y tareas sin `planItemId`:
   * se completa con el hito y la vuelta del texto y con las operaciones de la
   * pauta del equipo que tocan en ese hito — lo mismo que cuenta la revisión
   * automática para no volver a crearla.
   */
  private async ordenParaRegistrar(
    orden: SelectedOrden,
  ): Promise<SelectedOrden> {
    if (orden.pautaCycle != null && orden.pautaMilestone != null) return orden;
    const m = /^Pauta: ([\d.]+) (?:h|km) · ciclo (\d+)/.exec(
      orden.origenDetalle ?? '',
    );
    if (!m) return orden;
    const milestone = Number(m[1].replace(/\./g, ''));
    const cycle = Number(m[2]);
    const equipmentId = await this.resolveEquipmentId(orden.equipoId);
    if (!equipmentId || !Number.isFinite(milestone)) return orden;
    const items = await this.prisma.maintenancePlanItem.findMany({
      where: { plan: { equipmentId }, milestones: { has: milestone } },
      select: { id: true },
    });
    return {
      ...orden,
      pautaCycle: cycle,
      pautaMilestone: milestone,
      tareas: items.map((item, posicion) => ({
        id: item.id,
        texto: '',
        hecha: false,
        posicion,
        planItemId: item.id,
        notas: null,
        fotoKey: null,
        hechaPorNombre: null,
        hechaAt: null,
      })),
    };
  }

  /**
   * Mantiene el hallazgo ligado contando la misma historia que su orden:
   * COMPLETADA → CERRADO · CANCELADA → ABIERTO (vuelve a la bandeja del
   * taller). Solo en el CRUCE de estado — editar el título no lo toca.
   */
  private async syncHallazgoEstado(
    tx: Prisma.TransactionClient,
    orden: SelectedOrden,
    estadoAnterior: EstadoOT,
  ): Promise<void> {
    if (!orden.hallazgoId || orden.estado === estadoAnterior) return;

    const estadoHallazgo =
      orden.estado === EstadoOT.COMPLETADA
        ? 'CERRADO'
        : orden.estado === EstadoOT.CANCELADA
          ? 'ABIERTO'
          : null;
    if (!estadoHallazgo) return;

    // Condicionado a EN_PROCESO: si el supervisor ya lo cerró (o reabrió) a
    // mano, la transición de la orden no le pisa esa decisión.
    await tx.hallazgo.updateMany({
      where: { id: orden.hallazgoId, estado: 'EN_PROCESO' },
      data: { estado: estadoHallazgo },
    });
  }

  /**
   * Emite el evento de dominio correspondiente SOLO en el cruce de estado
   * (evita spam si `update` se llama sin cambiar `estado`, p.ej. solo
   * cambia el título). Fire-and-forget (`emit`, no `emitAsync`): la latencia
   * de notificación/correo no debe acoplarse a la respuesta del request.
   */
  private emitTransicionEstado(
    estadoAnterior: EstadoOT,
    orden: SelectedOrden,
  ): void {
    if (orden.estado === estadoAnterior) return;

    if (orden.estado === EstadoOT.ASIGNADA) {
      this.eventEmitter.emit(DOMAIN_EVENTS.ORDEN_ASSIGNED, {
        ordenId: orden.id,
        equipoId: orden.equipoId,
        asignadoId: orden.asignadoAId,
        titulo: orden.titulo,
      } satisfies OrdenAssignedEvent);
    } else if (orden.estado === EstadoOT.COMPLETADA) {
      this.eventEmitter.emit(DOMAIN_EVENTS.ORDEN_COMPLETED, {
        ordenId: orden.id,
        equipoId: orden.equipoId,
        titulo: orden.titulo,
      } satisfies OrdenCompletedEvent);
    }
  }

  /**
   * Marca/desmarca una tarea del checklist de la orden, con las notas de qué
   * se hizo y su foto de respaldo (taller). En las órdenes PREVENTIVAS que
   * nacen de la pauta (`pautaCycle`/`pautaMilestone`) hace dos cosas más, en
   * la MISMA transacción:
   *
   * 1. Escribe (o borra) el registro del ciclo (`MaintenanceRecord`): la
   *    grilla de la ficha del equipo y la tarjeta del tablero cuentan la
   *    misma historia, sin estados paralelos.
   * 2. Mueve la orden sola: con la primera tarea hecha pasa a EN_PROCESO, y
   *    con TODAS hechas a COMPLETADA — el mantenedor no cierra a mano. Al
   *    completarse, la lectura de la mantención (`lecturaMantencion`, o la
   *    actual del equipo) queda en los registros del hito: es el ancla. Si la
   *    marca no completa la orden, la lectura no se usa.
   */
  async updateTarea(
    ordenId: string,
    tareaId: string,
    dto: {
      hecha: boolean;
      notas?: string;
      fotoKey?: string;
      insumos?: { insumoId: string; cantidad: number }[];
      branchId?: string;
      lecturaMantencion?: number;
    },
    editor: Editor,
  ): Promise<TareaResponseDto> {
    const tarea = await this.prisma.tareaOT.findUnique({
      where: { id: tareaId },
      select: { id: true, ordenId: true, planItemId: true, texto: true },
    });

    if (!tarea || tarea.ordenId !== ordenId) {
      throw new NotFoundException(
        `Tarea con id "${tareaId}" no encontrada en la orden "${ordenId}"`,
      );
    }
    const ordenAnterior = await this.findOrdenOrThrow(ordenId);
    // Una orden cancelada es historial: una marca tardía (p. ej. sincronizada
    // desde un teléfono offline) no puede revivirla ni, en una orden de la
    // pauta que reemplazó una manual, volver a escribir su hito y mover el
    // último cambio hacia atrás.
    if (ordenAnterior.estado === EstadoOT.CANCELADA) {
      throw new ConflictException(
        'La operación está cancelada: ya no se pueden marcar sus tareas.',
      );
    }

    const insumos = dto.insumos ?? [];
    if (insumos.length > 0 && !dto.branchId) {
      throw new BadRequestException(
        'Indica la bodega de la que salen los insumos.',
      );
    }
    // Igual que en las intervenciones: `equipoId` de la OT es texto libre; si
    // se resuelve, el movimiento queda imputado a la unidad.
    const equipmentId =
      insumos.length > 0
        ? await this.resolveEquipmentId(ordenAnterior.equipoId)
        : null;
    // Una lectura inválida se rechaza ANTES de marcar nada (ni reclamar la
    // foto): si esta marca cierra la orden, se vuelve a validar y se escribe
    // dentro de la transacción.
    if (
      dto.lecturaMantencion != null &&
      dto.hecha &&
      ordenAnterior.pautaCycle != null &&
      ordenAnterior.estado !== EstadoOT.COMPLETADA
    ) {
      await this.resolverLecturaCierre(
        this.prisma,
        ordenAnterior,
        dto.lecturaMantencion,
      );
    }

    // La foto se reclama ANTES de la transacción (mismo criterio que
    // `IntervencionesService`): si la escritura falla, se descarta.
    const finalKey = dto.fotoKey
      ? await this.storage.claimTmp(dto.fotoKey, editor.id, 'tarea-photo')
      : undefined;

    const events: PendingStockEvents = [];
    let updated: Prisma.TareaOTGetPayload<{ select: typeof TAREA_SELECT }>;
    let orden: SelectedOrden = ordenAnterior;
    try {
      ({ updated, orden } = await this.prisma.$transaction(async (tx) => {
        const tareaActualizada = await tx.tareaOT.update({
          where: { id: tareaId },
          data: {
            hecha: dto.hecha,
            ...(dto.notas !== undefined ? { notas: dto.notas } : {}),
            ...(finalKey !== undefined ? { fotoKey: finalKey } : {}),
            // El "ver detalle" de la tarjeta: quién y cuándo la completó.
            ...(dto.hecha
              ? { hechaPorNombre: editor.name, hechaAt: new Date() }
              : { hechaPorNombre: null, hechaAt: null }),
          },
          select: TAREA_SELECT,
        });

        // Los insumos de ESTA tarea salen del stock en la misma transacción
        // (contrato de `StockService.issue`): si algo falla, no se descuenta.
        for (const insumo of insumos) {
          await this.stock.issue(
            {
              itemId: insumo.insumoId,
              branchId: dto.branchId as string,
              quantity: insumo.cantidad,
              reason: MovementReason.INTERVENTION,
              performedById: editor.id,
              equipmentId,
              reference: ordenId,
            },
            { tx, events },
          );
        }

        await this.syncRegistroCiclo(
          tx,
          ordenAnterior,
          tarea,
          dto.hecha,
          editor,
        );

        // Transición automática SOLO en las órdenes de la pauta: en las
        // demás, el estado lo maneja quien trabaja la orden.
        let actualizada: SelectedOrden = ordenAnterior;
        if (ordenAnterior.pautaCycle != null) {
          const tareas = await tx.tareaOT.findMany({
            where: { ordenId },
            select: { hecha: true },
          });
          const hechas = tareas.filter((t) => t.hecha).length;
          const nuevoEstado =
            tareas.length > 0 && hechas === tareas.length
              ? EstadoOT.COMPLETADA
              : hechas > 0 &&
                  (ordenAnterior.estado === EstadoOT.PENDIENTE ||
                    ordenAnterior.estado === EstadoOT.ASIGNADA)
                ? EstadoOT.EN_PROCESO
                : null;
          if (nuevoEstado && nuevoEstado !== ordenAnterior.estado) {
            actualizada = await tx.ordenTrabajo.update({
              where: { id: ordenId },
              data: {
                estado: nuevoEstado,
                ...(nuevoEstado === EstadoOT.COMPLETADA
                  ? { completedAt: new Date() }
                  : {}),
                // Sin nadie asignado, el responsable es quien trabajó la orden.
                ...(ordenAnterior.asignadoAId == null
                  ? { asignadoAId: editor.id }
                  : {}),
              },
              select: ORDEN_SELECT,
            });
            if (nuevoEstado === EstadoOT.COMPLETADA) {
              await this.aplicarLecturaCierre(
                tx,
                ordenAnterior,
                dto.lecturaMantencion,
                editor,
              );
            }
          }
        }
        // Sin cambio de estado igual queda responsable quien marcó la tarea.
        if (
          dto.hecha &&
          actualizada.asignadoAId == null &&
          ordenAnterior.asignadoAId == null
        ) {
          actualizada = await tx.ordenTrabajo.update({
            where: { id: ordenId },
            data: { asignadoAId: editor.id },
            select: ORDEN_SELECT,
          });
        }
        return { updated: tareaActualizada, orden: actualizada };
      }));
    } catch (error) {
      if (finalKey) await this.storage.discard(finalKey);
      throw error;
    }

    // Los avisos de stock bajo se emiten SOLO tras confirmar la transacción.
    this.stock.emitPending(events);

    this.logger.log(
      `Tarea ${tareaId} de la orden ${ordenId} marcada hecha=${dto.hecha}`,
    );
    // Después del commit, igual que `update`: la orden pudo cruzar de estado.
    this.emitTransicionEstado(ordenAnterior.estado, orden);

    return {
      id: updated.id,
      texto: updated.texto,
      hecha: updated.hecha,
      posicion: updated.posicion,
      notas: updated.notas,
      fotoUrl: updated.fotoKey
        ? await this.storage.sign(updated.fotoKey)
        : null,
      hechaPorNombre: updated.hechaPorNombre,
      hechaAt: updated.hechaAt ? updated.hechaAt.toISOString() : null,
    };
  }

  private async resolveEquipmentId(equipoId: string): Promise<string | null> {
    const byId = await this.prisma.equipment.findUnique({
      where: { id: equipoId },
      select: { id: true },
    });
    if (byId) return byId.id;

    const byCode = await this.prisma.equipment.findUnique({
      where: { internalCode: equipoId },
      select: { id: true },
    });
    return byCode?.id ?? null;
  }

  /**
   * La orden pasó a COMPLETADA: su mantención queda como ancla (la última
   * real, desde la que se cuenta la próxima). En una orden de pauta se le
   * pone la lectura a los registros del hito, escritos al marcar cada tarea
   * (y se crean los de las tareas sin marcar: un hito cuenta como hecho
   * aunque no se hayan marcado todas sus operaciones); en la de servicio de
   * un liviano sin pauta se crea su registro SERVICIO.
   *
   * Una PREVENTIVA hecha a mano (sin hito de la pauta) cuenta como la próxima
   * mantención (ver `resolverLecturaCierre`): se registra como si fuera la
   * orden de ese hito —o el servicio del liviano—, queda con el hito y la
   * vuelta como una orden de pauta y la orden del aviso abierta que
   * reemplaza se cancela.
   *
   * Cualquier otra orden no mueve el ancla (no se sabe a qué hito
   * corresponde) y la lectura se ignora. Va en la transacción del cierre.
   * Las manuales cuentan solo con `incluirManual: true` (el mantenedor la
   * declaró como la mantención de la pauta, `isScheduledService`); eliminar
   * «ya hecha» nunca las cuenta.
   */
  private async aplicarLecturaCierre(
    tx: Prisma.TransactionClient,
    orden: SelectedOrden,
    lectura: number | undefined,
    editor: Editor,
    opciones: { incluirManual?: boolean } = {},
  ): Promise<void> {
    const cierre = await this.resolverLecturaCierre(
      tx,
      orden,
      lectura,
      opciones,
    );
    if (!cierre) return;

    if (cierre.tipo === 'YA_REGISTRADA') return;

    if (cierre.tipo === 'LIVIANO') {
      // Sin kilometraje el registro no serviría de ancla y gastaría un número
      // de servicio.
      if (cierre.lectura == null) return;
      await this.crearServicioLiviano(tx, {
        equipmentId: cierre.equipmentId,
        description: orden.titulo,
        counterAt: cierre.lectura,
        editor,
        ordenId: orden.id,
      });
      await this.cancelarReemplazadas(tx, cierre.manual?.reemplazadas, orden);
      return;
    }

    // El admin puede «Finalizar» una orden olvidada con tareas sin marcar:
    // sus operaciones igual quedan hechas en el hito (sin marcar las tareas).
    // Las que ya tienen registro no se tocan (`skipDuplicates` sobre la
    // única `planItemId_cycle_milestone`); las de una operación borrada de
    // la pauta no se registran. Las tareas de una orden manual no están
    // atadas a la pauta: cuentan las operaciones de la pauta en ese hito.
    const items =
      cierre.manual?.items ?? (await this.operacionesDeLaOrden(tx, orden));
    if (items.length > 0) {
      await tx.maintenanceRecord.createMany({
        data: items.map((item) => ({
          equipmentId: cierre.equipmentId,
          planItemId: item.id,
          cycle: cierre.cycle,
          milestone: cierre.milestone,
          description: item.description,
          kind: item.kind,
          counterAt: cierre.lectura,
          doneById: editor.id,
          doneByName: editor.name,
          ordenId: orden.id,
        })),
        skipDuplicates: true,
      });
    }

    // `equipoId` de la OT es el que usó `syncRegistroCiclo` al marcar; el id
    // resuelto cubre una orden que guardó el código interno.
    await tx.maintenanceRecord.updateMany({
      where: {
        equipmentId: { in: [...new Set([cierre.equipmentId, orden.equipoId])] },
        planItemId: { not: null },
        cycle: cierre.cycle,
        milestone: cierre.milestone,
      },
      data: {
        // Sin lectura (equipo sin contador) se deja la de cada marca.
        ...(cierre.lectura != null ? { counterAt: cierre.lectura } : {}),
        doneAt: new Date(),
        // Las marcas de la grilla del mismo hito también son de esta orden.
        ordenId: orden.id,
      },
    });

    if (cierre.manual) {
      // Desde acá la orden manual es la de ese hito: la pizarra la corrige
      // («Editar último cambio») como una orden de la pauta.
      await tx.ordenTrabajo.update({
        where: { id: orden.id },
        data: { pautaCycle: cierre.cycle, pautaMilestone: cierre.milestone },
      });
      await this.cancelarReemplazadas(tx, cierre.manual.reemplazadas, orden);
    }
  }

  /** Las operaciones de la pauta a las que están atadas las tareas de la orden. */
  private async operacionesDeLaOrden(
    tx: Prisma.TransactionClient,
    orden: SelectedOrden,
  ): Promise<{ id: string; description: string; kind: string }[]> {
    const planItemIds = [
      ...new Set(
        orden.tareas
          .map((t) => t.planItemId)
          .filter((planItemId): planItemId is string => planItemId != null),
      ),
    ];
    if (planItemIds.length === 0) return [];
    return tx.maintenancePlanItem.findMany({
      where: { id: { in: planItemIds } },
      select: { id: true, description: true, kind: true },
    });
  }

  /**
   * Las órdenes del aviso (de la pauta o del servicio del liviano) que la
   * orden manual reemplazó: la mantención ya quedó registrada, así que salen
   * del tablero del taller como CANCELADAS, diciendo con qué orden se hizo.
   * Solo si siguen abiertas: el reintento de un cierre no las vuelve a tocar.
   */
  private async cancelarReemplazadas(
    tx: Prisma.TransactionClient,
    reemplazadas: OrdenReemplazada[] | undefined,
    manual: SelectedOrden,
  ): Promise<void> {
    const motivo = `Cancelada: la mantención se registró con la orden «${manual.titulo}»`;
    for (const reemplazada of reemplazadas ?? []) {
      await tx.ordenTrabajo.updateMany({
        where: { id: reemplazada.id, estado: { in: ESTADOS_ABIERTOS } },
        data: {
          estado: EstadoOT.CANCELADA,
          origenDetalle: reemplazada.origenDetalle
            ? `${reemplazada.origenDetalle} — ${motivo}`
            : motivo,
        },
      });
      this.logger.log(
        `Orden ${reemplazada.id} cancelada: la reemplazó la orden manual ${manual.id}`,
      );
    }
  }

  /**
   * El último cambio lo escribió OTRA orden que se completó después de crear
   * la manual `manual`: esa mantención ya está contada y la manual no puede
   * contarla otra vez (dos órdenes para el mismo trabajo, o la del aviso
   * finalizada mientras la manual seguía abierta).
   *
   * No sirve el `doneAt` del registro: lo renuevan una marca de la grilla o
   * «Editar último cambio» (y la mantención anterior lo guarda a mediodía).
   * Ni el `updatedAt` de la orden: lo renuevan el renombre del código del
   * equipo, un título o un reintento. Se usa `completedAt`, escrita solo al
   * completarla. Sin orden (marcas de la grilla), con la orden sin completar
   * (una de la pauta a medio marcar) o sin fecha de cierre no frena.
   */
  private async cerradaDespuesDe(
    db: Db,
    ordenId: string | null | undefined,
    manual: SelectedOrden,
  ): Promise<boolean> {
    if (!ordenId || ordenId === manual.id) return false;
    const otra = await db.ordenTrabajo.findUnique({
      where: { id: ordenId },
      select: { estado: true, completedAt: true },
    });
    if (!otra || otra.estado !== EstadoOT.COMPLETADA) return false;
    if (!otra.completedAt) return false;
    return otra.completedAt > manual.createdAt;
  }

  /**
   * Qué ancla escribe el cierre de la orden y con qué lectura, sin escribir
   * nada: si la lectura informada no vale, responde 400. La misma lectura
   * da siempre la misma respuesta (el reintento offline no cambia de suerte).
   * Null = la orden no mueve el ancla.
   *
   * Una PREVENTIVA hecha a mano (sin hito de la pauta, ni servicio de
   * liviano) que el mantenedor declara como la mantención de la pauta
   * (`isScheduledService`, que llega como `incluirManual`) cuenta como la
   * próxima mantención del equipo (decisión del cliente, 01/12/2026: el
   * taller las crea a mano y la pizarra seguía mostrando la mantención
   * pendiente; los chequeos también nacen PREVENTIVA y no cuentan):
   * - Con pauta, el próximo hito que muestra la pizarra
   *   (`computeMaintenanceStatus` desde el último cambio; sin él, con la
   *   lectura de la mantención). Una orden de la pauta abierta presta su hito
   *   solo si es ese o el del último cambio (tareas ya marcadas). Todas las
   *   órdenes de la pauta abiertas del equipo se cancelan.
   * - Liviano en km sin pauta, su servicio (y se cancelan las órdenes de
   *   servicio abiertas).
   * - Si el último cambio lo escribió otra orden completada después de crear
   *   la manual, esa mantención ya está contada: no mueve el ancla ni cancela.
   * - Cualquier otro equipo, como antes: no mueve nada.
   */
  private async resolverLecturaCierre(
    db: Db,
    orden: SelectedOrden,
    lectura: number | undefined,
    opciones: { incluirManual?: boolean } = {},
  ): Promise<CierreLectura | null> {
    const pautaPropia =
      orden.pautaCycle != null && orden.pautaMilestone != null
        ? { cycle: orden.pautaCycle, milestone: orden.pautaMilestone }
        : null;
    const servicioLiviano =
      !pautaPropia &&
      orden.origen === OrigenOT.PREVENTIVO &&
      orden.tipo === TipoOT.PREVENTIVA &&
      (orden.origenDetalle?.startsWith(LIGHT_SERVICE_ORIGEN_PREFIX) ?? false);
    const manual =
      // Solo si el mantenedor la declaró como la mantención de la pauta
      // (`isScheduledService`): un chequeo creado como PREVENTIVA no mueve
      // la pizarra (pedido del cliente, 01/12/2026).
      opciones.incluirManual === true &&
      !pautaPropia &&
      !servicioLiviano &&
      orden.tipo === TipoOT.PREVENTIVA &&
      // Una orden de la pauta anterior al hito estructurado solo lo tiene en
      // el texto («Pauta: 250 h · ciclo 2»): no es manual.
      !(orden.origenDetalle?.startsWith(PAUTA_ORIGEN_PREFIX) ?? false);
    if (!pautaPropia && !servicioLiviano && !manual) return null;

    // Mismo criterio que `resolveEquipmentId`: id de Flota o código interno.
    const select = {
      id: true,
      internalCode: true,
      equipmentClass: true,
      controlUnit: true,
      currentHourmeter: true,
      currentMileage: true,
    } satisfies Prisma.EquipmentSelect;
    const equipo =
      (await db.equipment.findUnique({
        where: { id: orden.equipoId },
        select,
      })) ??
      (await db.equipment.findUnique({
        where: { internalCode: orden.equipoId },
        select,
      }));
    if (!equipo) return null;

    const actual =
      equipo.controlUnit === 'KM'
        ? equipo.currentMileage
        : equipo.currentHourmeter;

    let pauta = pautaPropia;
    let manualPauta: Extract<CierreLectura, { tipo: 'PAUTA' }>['manual'];
    let manualLiviano: Extract<CierreLectura, { tipo: 'LIVIANO' }>['manual'];
    if (manual) {
      const plan = await db.maintenancePlan.findUnique({
        where: { equipmentId: equipo.id },
        include: { items: true },
      });
      // Las órdenes del aviso guardan el id de Flota; las del taller, a veces
      // el código interno: se buscan por los dos.
      const delEquipo = {
        id: { not: orden.id },
        equipoId: { in: [...new Set([equipo.id, equipo.internalCode])] },
        origen: OrigenOT.PREVENTIVO,
        estado: { in: ESTADOS_ABIERTOS },
      };
      if (plan) {
        // TODAS las órdenes de la pauta abiertas del equipo (también las de
        // antes del hito estructurado, que solo lo tienen en «Pauta: …»): la
        // mantención manual las reemplaza y se cancelan.
        const abiertas = await db.ordenTrabajo.findMany({
          where: {
            ...delEquipo,
            OR: [
              { pautaCycle: { not: null }, pautaMilestone: { not: null } },
              { origenDetalle: { startsWith: PAUTA_ORIGEN_PREFIX } },
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            pautaCycle: true,
            pautaMilestone: true,
            origenDetalle: true,
          },
        });
        const reemplazadas = abiertas.map((o) => ({
          id: o.id,
          origenDetalle: o.origenDetalle,
        }));
        const ancla = (await loadPlanAnchors(db, [equipo.id])).get(equipo.id);
        // Otra orden cerró la mantención después de crear esta: contarla otra
        // vez saltaría un hito.
        if (await this.cerradaDespuesDe(db, ancla?.ordenId, orden)) {
          this.logger.warn(
            `Orden ${orden.id}: el último cambio de ${equipo.internalCode} (${ancla?.milestone} · ciclo ${ancla?.cycle}) lo cerró la orden ${ancla?.ordenId} después de crearse la manual — no mueve el ancla`,
          );
          return { tipo: 'YA_REGISTRADA' };
        }
        // La próxima que muestra la pizarra: misma regla y misma ancla. Sin
        // ancla sale del contador: el de la mantención (un cierre tardío u
        // offline no puede caer en el hito de hoy), o el actual.
        const { next } = computeMaintenanceStatus(
          {
            milestones: plan.milestones,
            initialMilestone: plan.initialMilestone,
            items: planItemsForStatus(plan),
          },
          lectura ?? actual ?? null,
          ancla ?? null,
        );
        const mismo = (
          a: { cycle: number; milestone: number } | null | undefined,
          b: { cycle: number | null; milestone: number | null },
        ) => a != null && a.cycle === b.cycle && a.milestone === b.milestone;
        // Una orden de la pauta abierta solo presta su hito si es el próximo
        // o el del último cambio (sus tareas marcadas ya son el ancla): uno
        // más adelante saltaría hitos.
        const deLaAbierta = abiertas.find(
          (o) =>
            o.pautaCycle != null &&
            o.pautaMilestone != null &&
            (mismo(next, {
              cycle: o.pautaCycle,
              milestone: o.pautaMilestone,
            }) ||
              mismo(ancla, {
                cycle: o.pautaCycle,
                milestone: o.pautaMilestone,
              })),
        );
        if (
          deLaAbierta?.pautaCycle != null &&
          deLaAbierta.pautaMilestone != null
        ) {
          pauta = {
            cycle: deLaAbierta.pautaCycle,
            milestone: deLaAbierta.pautaMilestone,
          };
        } else if (next) {
          pauta = { cycle: next.cycle, milestone: next.milestone };
        } else {
          return null;
        }
        const hito = pauta.milestone;
        const items = planItemsForStatus(plan)
          .filter((i) => i.milestones.includes(hito))
          .map((i) => ({ id: i.id, description: i.description, kind: i.kind }));
        // Un hito sin operaciones no deja registro que sirva de ancla.
        if (items.length === 0) {
          this.logger.warn(
            `Orden ${orden.id}: el hito ${hito} de la pauta de ${equipo.internalCode} no tiene operaciones — la mantención manual no mueve el ancla`,
          );
          return null;
        }
        manualPauta = { items, reemplazadas };
      } else if (
        equipo.equipmentClass === 'LIGHT' &&
        equipo.controlUnit === 'KM'
      ) {
        const abiertas = await db.ordenTrabajo.findMany({
          where: {
            ...delEquipo,
            tipo: TipoOT.PREVENTIVA,
            origenDetalle: { startsWith: LIGHT_SERVICE_ORIGEN_PREFIX },
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, origenDetalle: true },
        });
        // Mismo resguardo que en la pauta: otra orden cerró el servicio
        // después de crear esta.
        const ancla = (await loadLightAnchors(db, [equipo.id])).get(equipo.id);
        if (await this.cerradaDespuesDe(db, ancla?.ordenId, orden)) {
          this.logger.warn(
            `Orden ${orden.id}: el último servicio de ${equipo.internalCode} lo cerró la orden ${ancla?.ordenId} después de crearse la manual — no mueve el ancla`,
          );
          return { tipo: 'YA_REGISTRADA' };
        }
        manualLiviano = { reemplazadas: abiertas };
      } else {
        return null;
      }
    }

    // La regla de los 10.000 km es solo de los livianos en km sin pauta: si
    // después recibió pauta, manda la pauta.
    if (servicioLiviano) {
      if (equipo.equipmentClass !== 'LIGHT' || equipo.controlUnit !== 'KM') {
        return null;
      }
      const plan = await db.maintenancePlan.findUnique({
        where: { equipmentId: equipo.id },
        select: { id: true },
      });
      if (plan) return null;
    }

    if (lectura != null) {
      assertLecturaNoSuperaActual(lectura, actual);
      // La anterior es la del mismo tipo de ancla. En la pauta se excluye
      // este hito y vuelta: sus registros (de las marcas) ya pueden ser el
      // ancla, y corregir la lectura hacia abajo no puede chocar consigo.
      const anclas = pauta
        ? await loadPlanAnchors(db, [equipo.id], pauta)
        : await loadLightAnchors(db, [equipo.id]);
      assertLecturaNoBajaDeAnterior(lectura, anclas.get(equipo.id));
    }

    const usada = lectura ?? actual;
    return pauta
      ? {
          tipo: 'PAUTA',
          equipmentId: equipo.id,
          ...pauta,
          lectura: usada,
          ...(manualPauta ? { manual: manualPauta } : {}),
        }
      : {
          tipo: 'LIVIANO',
          equipmentId: equipo.id,
          lectura: usada,
          ...(manualLiviano ? { manual: manualLiviano } : {}),
        };
  }

  /**
   * El registro del servicio de un liviano sin pauta (no es de ninguna
   * operación): `planItemId` nulo, `kind` SERVICIO y el intervalo de 10.000
   * km como hito. La vuelta es el número de servicio del equipo.
   */
  private async crearServicioLiviano(
    tx: Prisma.TransactionClient,
    servicio: {
      equipmentId: string;
      description: string;
      counterAt: number;
      editor: Editor;
      /** Por defecto, ahora. */
      doneAt?: Date;
      /** La orden del servicio (ver `MaintenanceRecord.ordenId`). */
      ordenId: string;
    },
  ): Promise<void> {
    const previos = await tx.maintenanceRecord.count({
      where: {
        equipmentId: servicio.equipmentId,
        planItemId: null,
        kind: LIGHT_SERVICE_RECORD_KIND,
      },
    });
    await tx.maintenanceRecord.create({
      data: {
        equipmentId: servicio.equipmentId,
        planItemId: null,
        kind: LIGHT_SERVICE_RECORD_KIND,
        milestone: LIGHT_SERVICE_INTERVAL_KM,
        cycle: previos + 1,
        description: servicio.description,
        counterAt: servicio.counterAt,
        doneById: servicio.editor.id,
        doneByName: servicio.editor.name,
        ordenId: servicio.ordenId,
        ...(servicio.doneAt ? { doneAt: servicio.doneAt } : {}),
      },
    });
  }

  /**
   * El registro del ciclo que respalda la tarea (solo órdenes nacidas de la
   * pauta, con `planItemId`): marcarla lo escribe, desmarcarla lo borra. El
   * upsert no pisa quién/cuándo si ya estaba registrada desde la grilla.
   */
  private async syncRegistroCiclo(
    tx: Prisma.TransactionClient,
    orden: SelectedOrden,
    tarea: { planItemId: string | null; texto: string },
    hecha: boolean,
    editor: { id: string; name: string },
  ): Promise<void> {
    if (
      orden.pautaCycle == null ||
      orden.pautaMilestone == null ||
      !tarea.planItemId
    ) {
      return;
    }

    if (!hecha) {
      await tx.maintenanceRecord.deleteMany({
        where: {
          planItemId: tarea.planItemId,
          cycle: orden.pautaCycle,
          milestone: orden.pautaMilestone,
        },
      });
      return;
    }

    const planItem = await tx.maintenancePlanItem.findUnique({
      where: { id: tarea.planItemId },
      select: { description: true, kind: true },
    });
    const equipo = await tx.equipment.findUnique({
      where: { id: orden.equipoId },
      select: {
        controlUnit: true,
        currentHourmeter: true,
        currentMileage: true,
      },
    });
    const counterAt =
      equipo?.controlUnit === 'KM'
        ? (equipo?.currentMileage ?? null)
        : (equipo?.currentHourmeter ?? null);

    await tx.maintenanceRecord.upsert({
      where: {
        planItemId_cycle_milestone: {
          planItemId: tarea.planItemId,
          cycle: orden.pautaCycle,
          milestone: orden.pautaMilestone,
        },
      },
      create: {
        equipmentId: orden.equipoId,
        planItemId: tarea.planItemId,
        cycle: orden.pautaCycle,
        milestone: orden.pautaMilestone,
        description: planItem?.description ?? tarea.texto,
        kind: planItem?.kind ?? 'OTRO',
        counterAt,
        doneById: editor.id,
        doneByName: editor.name,
        ordenId: orden.id,
      },
      // Ya estaba hecha (p. ej. desde la grilla del ciclo): no se pisa quién
      // ni cuándo, pero queda ligada a la orden que la cerró.
      update: { ordenId: orden.id },
    });
  }

  private async findOrdenOrThrow(id: string): Promise<SelectedOrden> {
    const orden = await this.prisma.ordenTrabajo.findUnique({
      where: { id },
      select: ORDEN_SELECT,
    });

    if (!orden) {
      throw new NotFoundException(
        `Orden de trabajo con id "${id}" no encontrada`,
      );
    }

    return orden;
  }

  // Async por la foto del checklist: la URL firmada se arma al responder y
  // nunca se expone la key cruda (mismo criterio que `IntervencionesService`).
  private async toResponseDto(
    orden: SelectedOrden,
    asignados: Map<string, AsignadoResponseDto>,
  ): Promise<OrdenResponseDto> {
    return {
      id: orden.id,
      equipoId: orden.equipoId,
      hallazgoId: orden.hallazgoId,
      titulo: orden.titulo,
      estado: orden.estado,
      prioridad: orden.prioridad,
      tipo: orden.tipo,
      origen: orden.origen,
      origenDetalle: orden.origenDetalle,
      pautaMilestone: orden.pautaMilestone,
      pautaCycle: orden.pautaCycle,
      asignadoA: orden.asignadoAId
        ? (asignados.get(orden.asignadoAId) ?? null)
        : null,
      tareas: await Promise.all(
        orden.tareas.map(async (tarea) => ({
          id: tarea.id,
          texto: tarea.texto,
          hecha: tarea.hecha,
          posicion: tarea.posicion,
          notas: tarea.notas,
          fotoUrl: tarea.fotoKey
            ? await this.storage.sign(tarea.fotoKey)
            : null,
          hechaPorNombre: tarea.hechaPorNombre,
          hechaAt: tarea.hechaAt ? tarea.hechaAt.toISOString() : null,
        })),
      ),
      createdAt: orden.createdAt.toISOString(),
      updatedAt: orden.updatedAt.toISOString(),
    };
  }
}
